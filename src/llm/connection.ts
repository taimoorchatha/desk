// Which credentials desk reaches Claude with, and the one model object the
// reply loop holds. Connecting swaps the model behind that object, so a new key
// works without a restart; a reply already streaming finishes on the old one.
import Anthropic, { type ClientOptions } from "@anthropic-ai/sdk";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Llm } from "../types.ts";
import { createAnthropicLlm } from "./anthropic.ts";
import { chooseLlm, createCannedLlm, type LlmMode } from "./choose.ts";

export type KeySource = "env" | "file" | "ant-profile";
export type ConnectionStatus = { llm: LlmMode; provider: "anthropic" | null; keySource: KeySource | null };
export type Connection = ReturnType<typeof createConnection>;

type ConnectionOpts = {
  home: string; // DESK_HOME, which keeps the saved key
  env: Record<string, string | undefined>;
  forceFake: boolean;
  fetch?: ClientOptions["fetch"]; // tests answer for the API
  timeoutMs?: number;
};

const savedFile = z.object({ anthropic: z.object({ apiKey: z.string().min(1) }).optional() });

function credentialsPath(home: string): string {
  return join(home, "credentials.json");
}

function readSavedKey(home: string): string | undefined {
  const path = credentialsPath(home);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = savedFile.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (parsed.success) return parsed.data.anthropic?.apiKey;
  } catch {}
  // Only the path: the parse error could quote the file, key and all.
  console.warn(`desk: ignoring ${path}, which isn't the JSON desk writes`);
  return undefined;
}

// The file is made owner-only before the key goes in, and renamed into place,
// so the key is never readable by others and a crash never leaves half of it.
function saveKey(home: string, apiKey: string): void {
  const path = credentialsPath(home);
  const temp = `${path}.tmp`;
  writeFileSync(temp, "", { mode: 0o600 });
  // writeFileSync's mode only applies when it creates the file.
  chmodSync(temp, 0o600);
  writeFileSync(temp, `${JSON.stringify({ anthropic: { apiKey } }, null, 2)}\n`);
  renameSync(temp, path);
}

type Credential = { name: string; source: KeySource; client: Anthropic };

// The order: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, the saved key, then the
// `ant auth login` profile, which the SDK finds when given no key.
function credentialsInOrder(opts: ConnectionOpts): Credential[] {
  const shared = { maxRetries: 0, fetch: opts.fetch };
  const { ANTHROPIC_API_KEY: envKey, ANTHROPIC_AUTH_TOKEN: envToken } = opts.env;
  const found: Credential[] = [];
  if (envKey) found.push({ name: "ANTHROPIC_API_KEY", source: "env", client: new Anthropic({ ...shared, apiKey: envKey }) });
  if (envToken) found.push({ name: "ANTHROPIC_AUTH_TOKEN", source: "env", client: new Anthropic({ ...shared, authToken: envToken }) });
  const saved = readSavedKey(opts.home);
  if (saved) found.push({ name: "credentials.json", source: "file", client: new Anthropic({ ...shared, apiKey: saved }) });
  // null stops the SDK reading the environment itself, so only the profile is left.
  const profile = new Anthropic({ ...shared, apiKey: null, authToken: null });
  found.push({ name: "the ant profile", source: "ant-profile", client: profile });
  return found;
}

// The API's own words, such as "invalid x-api-key", without the SDK's status prefix.
function apiReason(err: unknown): string {
  const body = err instanceof Anthropic.APIError ? (err.error as { error?: { message?: string } } | undefined) : undefined;
  if (body?.error?.message) return body.error.message;
  return err instanceof Error ? err.message : String(err);
}

export function createConnection(opts: ConnectionOpts) {
  let current: Llm = createCannedLlm();
  let status: ConnectionStatus = { llm: "fake", provider: null, keySource: null };

  // What the reply loop holds: each call goes to whichever model is current.
  const llm: Llm = {
    listModels: () => current.listModels(),
    stream: (req, onEvent, signal) => current.stream(req, onEvent, signal),
  };

  // Connecting, pasting a key and disconnecting each read or change the saved
  // file, wait on the API, then set the model. They run one at a time, so a
  // slow check begun before a Disconnect can't bring the deleted key back.
  let previous: Promise<unknown> = Promise.resolve();
  function oneAtATime<T>(operation: () => Promise<T>): Promise<T> {
    const next = previous.then(operation);
    previous = next.catch(() => {});
    return next;
  }

  // At start-up and on "Check again": the first credential in the order that
  // works, or the fake. A refused one moves on to the next, so a stale key in
  // the environment can't hide a good saved one; the reason names each refusal.
  async function connectNow(): Promise<string> {
    if (opts.forceFake) return useFake("DESK_LLM=fake");
    const refusals: string[] = [];
    for (const { name, source, client } of credentialsInOrder(opts)) {
      const chosen = await chooseLlm(createAnthropicLlm(client), { timeoutMs: opts.timeoutMs });
      if (chosen.mode === "fake") {
        refusals.push(`${name}: ${chosen.reason}`);
        continue;
      }
      current = chosen.llm;
      status = { llm: "anthropic", provider: "anthropic", keySource: source };
      return [...refusals, `${name}: ${chosen.reason}`].join("; ");
    }
    return useFake(refusals.join("; "));
  }

  function useFake(reason: string): string {
    current = createCannedLlm();
    status = { llm: "fake", provider: null, keySource: null };
    return reason;
  }

  // Tries a pasted key before keeping it. Returns why the API refused it, or
  // null once it is saved and in use; a refused key changes nothing.
  async function useKeyNow(apiKey: string): Promise<string | null> {
    const candidate = createAnthropicLlm(new Anthropic({ apiKey, maxRetries: 0, fetch: opts.fetch }));
    try {
      await candidate.listModels();
    } catch (err) {
      return apiReason(err);
    }
    saveKey(opts.home, apiKey);
    current = candidate;
    status = { llm: "anthropic", provider: "anthropic", keySource: "file" };
    return null;
  }

  // "Disconnect saved key": the file goes, and the order runs again without it,
  // so desk lands on the environment, the ant profile or the fake. Undo is
  // pasting the key again; no copy is kept.
  async function forgetKeyNow(): Promise<string> {
    const path = credentialsPath(opts.home);
    rmSync(path, { force: true });
    // A crash in the middle of saveKey can leave the key in the temp file.
    rmSync(`${path}.tmp`, { force: true });
    return connectNow();
  }

  return {
    llm,
    status: () => status,
    connect: () => oneAtATime(connectNow),
    useKey: (apiKey: string) => oneAtATime(() => useKeyNow(apiKey)),
    forgetKey: () => oneAtATime(forgetKeyNow),
  };
}
