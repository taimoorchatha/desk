// Which credentials desk reaches Claude with, and the one model object the
// reply loop holds. Connecting swaps the model behind that object, so a new key
// works without a restart; a reply already streaming finishes on the old one.
import Anthropic, { type ClientOptions } from "@anthropic-ai/sdk";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { builtinAgents } from "../agents/index.ts";
import { readRemembered, rememberedFile } from "../agents/remembered.ts";
import type { BackgroundCause, Llm, ModelInfo } from "../types.ts";
import { createAnthropicLlm } from "./anthropic.ts";
import { chooseLlm, createCannedLlm, type LlmMode } from "./choose.ts";
import { fetchModelServer } from "../http/local-fetch.ts";
import { readSettings } from "../settings/file.ts";
import { LlmError } from "./error.ts";
import { type Fetch, ISSUER, SignInError } from "./chatgpt/oauth.ts";
import { type ChatGptStatus, createChatGptSession } from "./chatgpt/session.ts";
import { createOpenAiProvider } from "./openai/provider.ts";
import { PROFILES, SIGN_IN_FIRST, usesSignIn } from "./openai/profiles.ts";
import { CHATGPT_ADDRESS, type Endpoint, type EndpointKind, isLoopbackHost, KEY_REFUSAL, keyMayTravel, normalizeAddress, probeEndpoint, type Reachability, unencryptedWarning } from "./endpoints.ts";

export type KeySource = "env" | "file" | "ant-profile";
type AnthropicStatus = { llm: LlmMode; provider: "anthropic" | null; keySource: KeySource | null };
// What the browser may know of an endpoint: whether a key is held, never the key.
// reachable and error are null until the endpoint has been checked.
export type EndpointStatus = Endpoint & {
  hasKey: boolean;
  keySource: "env" | "file" | "signin" | null;
  reachable: boolean | null;
  error: string | null;
  warning: string | null;
};
// testServer says the sign-in is the dev fake's, so Settings can say so (docs/spec/chatgpt.md, decision 10).
export type ConnectionStatus = AnthropicStatus & { endpoints: EndpointStatus[]; chatgpt: ChatGptStatus & { testServer: boolean } };
export type Connection = ReturnType<typeof createConnection>;

type ConnectionOpts = {
  home: string; // DESK_HOME, which keeps the saved keys
  settingsFile?: string; // where the endpoints are; DESK_HOME's settings.json when left out
  env: Record<string, string | undefined>;
  forceFake: boolean;
  fetch?: ClientOptions["fetch"]; // tests answer for the API
  timeoutMs?: number;
};

// What each provider keeps in credentials.json:
// { "anthropic": { "apiKey": ... }, "keys": { "<endpoint address>": { "apiKey": ... } } }
const keyEntry = z.object({ apiKey: z.string().min(1) });

// The one address OPENAI_API_KEY is for; an endpoint moved elsewhere never gets it.
export const OPENAI_ADDRESS = "https://api.openai.com/v1";

// Where ChatGPT's sign-in and API are. DESK_CHATGPT_FAKE points both at a fake
// on this machine for the golden paths, honoured only in dev mode (`bun run dev`
// sets DESK_DEV=1). The session keeps sign-ins apart by issuer, so a real token
// never goes to the fake, nor a fake one to OpenAI.
function chatGptServer(env: Record<string, string | undefined>): { issuer: string; address: string } {
  const fake = env.DESK_DEV === "1" ? env.DESK_CHATGPT_FAKE : undefined;
  const url = fake ? URL.parse(fake) : null;
  const isLocalOrigin = url !== null && url.protocol === "http:" && isLoopbackHost(url.hostname) && url.origin === fake;
  if (!isLocalOrigin) return { issuer: ISSUER, address: CHATGPT_ADDRESS };
  return { issuer: fake!, address: `${fake}/v1` };
}

// The first half of what a ChatGPT chat says when it didn't run on its own.
const NOT_IN_BACKGROUND: Record<BackgroundCause, string> = {
  peer: "Not run for another chat's message:",
  resume: "Not resumed after desk restarted:",
  yolo: "YOLO's next step didn't run:",
};

function credentialsPath(home: string): string {
  return join(home, "credentials.json");
}

// Kept as a plain object so a save or forget touches one provider's entry and
// leaves every other entry, and any key this desk doesn't know, as it was.
type SavedFile = Record<string, unknown>;

export function readSavedFile(home: string): { saved: SavedFile; problem?: string } {
  const path = credentialsPath(home);
  if (!existsSync(path)) return { saved: {} };
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    const isObject = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
    if (isObject) return { saved: parsed as SavedFile };
  } catch {}
  // Only the path: the parse error could quote the file, keys and all.
  return { saved: {}, problem: `desk: ignoring ${path}, which isn't the JSON desk writes` };
}

function readSavedKey(home: string): string | undefined {
  const { saved, problem } = readSavedFile(home);
  if (problem) console.warn(problem);
  const entry = keyEntry.safeParse(saved.anthropic);
  return entry.success ? entry.data.apiKey : undefined;
}

// Raw, not parsed as a whole: one entry desk doesn't understand must not hide,
// rewrite or delete its neighbours. An entry is checked only when it is used.
function savedEndpointKeys(saved: SavedFile): Record<string, unknown> {
  const keys = saved.keys;
  const isObject = typeof keys === "object" && keys !== null && !Array.isArray(keys);
  return isObject ? { ...(keys as Record<string, unknown>) } : {};
}

// The file is made owner-only before any key goes in, and renamed into place,
// so a key is never readable by others and a crash never leaves half of one.
export function writeSavedFile(home: string, saved: SavedFile): void {
  const path = credentialsPath(home);
  const temp = `${path}.tmp`;
  writeFileSync(temp, "", { mode: 0o600 });
  // writeFileSync's mode only applies when it creates the file.
  chmodSync(temp, 0o600);
  writeFileSync(temp, `${JSON.stringify(saved, null, 2)}\n`);
  renameSync(temp, path);
}

// What is left once one entry goes. An empty file is deleted rather than kept.
function writeOrRemoveSavedFile(home: string, saved: SavedFile): void {
  if (Object.keys(saved).length > 0) return writeSavedFile(home, saved);
  rmSync(credentialsPath(home), { force: true });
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
  let status: AnthropicStatus = { llm: "fake", provider: null, keySource: null };

  // What the reply loop holds: a chat on Anthropic goes to whichever model is
  // current; a chat on an endpoint goes to that endpoint's adapter. Under
  // DESK_LLM=fake no endpoint is ever asked, so a fake reply can't land in a
  // chat pinned to a real provider.
  const llm: Llm = {
    async listModels() {
      const fromEndpoints = opts.forceFake ? [] : await openai.listModels();
      const hasClaude = status.llm === "anthropic";
      // A failing Claude list only matters when no endpoint has models to show.
      const claude = hasClaude ? await current.listModels().catch((err) => (fromEndpoints.length > 0 ? [] : Promise.reject(err))) : [];
      const merged = [...claude, ...fromEndpoints];
      // The fake is listed only when no provider works; an agent isn't one.
      const models = merged.length > 0 ? merged : await current.listModels();
      return [...models, ...agentModels()];
    },
    async stream(req, onEvent, signal) {
      const isAnthropic = req.provider === undefined || req.provider === "anthropic";
      if (isAnthropic) return current.stream(req, onEvent, signal);
      if (opts.forceFake) throw new LlmError(`This chat's provider, ${req.provider}, isn't set up.`, { retryable: false });
      return openai.stream(req, onEvent, signal);
    },
    // On-demand compaction is Anthropic's alone; a chat anywhere else gets
    // desk's own summary from the runner (docs/spec/compaction.md, decision 14).
    // With no working key, current is the canned fake, whose block carries a
    // signature the API never issued: stored, it would fail the chat once a
    // key works again, so nothing is compacted until then.
    async compact(req, instructions, signal) {
      const isAnthropic = req.provider === undefined || req.provider === "anthropic";
      if (!isAnthropic || !current.compact) throw new LlmError("This chat's provider can't compact on demand.", { retryable: false });
      const hasClaude = status.llm === "anthropic";
      if (!hasClaude) throw new LlmError("No working Anthropic key, so this chat can't be compacted on demand.", { retryable: false });
      return current.compact(req, instructions, signal);
    },
    async modelFacts(provider, model) {
      if (opts.forceFake) throw new LlmError(`This chat's provider, ${provider}, isn't set up.`, { retryable: false });
      return openai.modelFacts(provider, model);
    },
    // The terms ask for express consent before background use of the plan, so
    // until the owner turns the switch on, a ChatGPT chat runs only on the
    // owner's own message. Read each time, so the switch applies at once.
    backgroundRefusal(provider, cause) {
      const endpoint = endpointNamed(provider);
      if (!endpoint || !usesSignIn(endpoint)) return null;
      if (readSettings(settingsFile()).settings.chatgpt?.background === true) return null;
      return `${NOT_IN_BACKGROUND[cause]} "Let ChatGPT chats run in the background" is off in Settings, so it runs only on your own message. Send one to go on.`;
    },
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
    writeSavedFile(opts.home, { ...readSavedFile(opts.home).saved, anthropic: { apiKey } });
    current = candidate;
    status = { llm: "anthropic", provider: "anthropic", keySource: "file" };
    return null;
  }

  // "Disconnect saved key": the Anthropic entry goes, the other providers' keys
  // stay, and the order runs again without it, so desk lands on the environment,
  // the ant profile or the fake. Undo is pasting the key again; no copy is kept.
  async function forgetKeyNow(): Promise<string> {
    const { saved, problem } = readSavedFile(opts.home);
    // A file desk can't read holds nothing worth keeping, and may hold a key.
    if (problem) rmSync(credentialsPath(opts.home), { force: true });
    else {
      const { anthropic: _forgotten, ...others } = saved;
      writeOrRemoveSavedFile(opts.home, others);
    }
    // A crash in the middle of a write can leave a key in the temp file.
    rmSync(`${credentialsPath(opts.home)}.tmp`, { force: true });
    return connectNow();
  }

  // The key to send to an endpoint: the one saved for exactly this address,
  // else OPENAI_API_KEY for OpenAI's own address. The saved one wins because the
  // owner pasted it and the server accepted it; a stale key in the environment
  // must not take its place. The address is normalized before the lookup. A key
  // never goes over plain http to another machine, and an endpoint moved to
  // another address has no key.
  function keyFor(address: string): { apiKey: string; source: "env" | "file" } | undefined {
    const checked = normalizeAddress(address);
    if ("error" in checked || !keyMayTravel(checked.address)) return undefined;
    const fromFile = keyEntry.safeParse(savedEndpointKeys(readSavedFile(opts.home).saved)[checked.address]);
    if (fromFile.success) return { apiKey: fromFile.data.apiKey, source: "file" };
    const fromEnv = opts.env.OPENAI_API_KEY;
    if (checked.address === OPENAI_ADDRESS && fromEnv) return { apiKey: fromEnv, source: "env" };
    return undefined;
  }

  // Returns why the key can't be kept for this address, or null once it is saved.
  async function saveEndpointKeyNow(address: string, apiKey: string): Promise<string | null> {
    const checked = normalizeAddress(address);
    if ("error" in checked) return checked.error;
    if (!keyMayTravel(checked.address)) return KEY_REFUSAL;
    const { saved } = readSavedFile(opts.home);
    writeSavedFile(opts.home, { ...saved, keys: { ...savedEndpointKeys(saved), [checked.address]: { apiKey } } });
    return null;
  }

  async function forgetEndpointKeyNow(address: string): Promise<void> {
    const { saved } = readSavedFile(opts.home);
    const remaining = savedEndpointKeys(saved);
    const checked = normalizeAddress(address);
    // The address as given too, so a key written by hand can still be forgotten.
    delete remaining[address];
    if ("address" in checked) delete remaining[checked.address];
    lastChecks.clear();
    const { keys: _old, ...rest } = saved;
    const hasKeysLeft = Object.keys(remaining).length > 0;
    writeOrRemoveSavedFile(opts.home, hasKeysLeft ? { ...rest, keys: remaining } : rest);
  }

  const lastChecks = new Map<string, Reachability>();
  const checkKey = (endpoint: Endpoint) => `${endpoint.id} ${endpoint.baseUrl}`;

  // Read each time, so a save, a hand edit or a restored version applies at once.
  const settingsFile = () => opts.settingsFile ?? join(opts.home, "settings.json");
  function endpointList(): Endpoint[] {
    return readSettings(settingsFile()).settings.endpoints ?? [];
  }
  const endpointNamed = (id: string) => endpointList().find((endpoint) => endpoint.id === id);

  // Where this desk's agents are read from: its settings, its model and its environment.
  const agentSource = () => ({ file: settingsFile(), fakeModel: opts.forceFake, env: opts.env });

  // The picker's "Agents" (docs/spec/acp.md, decision 9): each agent that is on
  // and found, as the model of its own provider. No real one on the fake model.
  function agentModels(): ModelInfo[] {
    const agents = builtinAgents(agentSource());
    const usable = agents.filter((agent) => {
      const { on, found } = agent.state();
      return on && found !== undefined;
    });
    return usable.map(({ profile }) => {
      const note = profile.id === "fake" ? "Test agent" : `${profile.name}'s own agent, tools and history`;
      const info: ModelInfo = { id: profile.id, name: profile.name, provider: profile.id, efforts: [], contextWindow: 0, tools: "native", note };
      const remembered = readRemembered(rememberedFile(settingsFile()))[profile.id];
      if (remembered) info.agentOptions = remembered;
      return info;
    });
  }
  const chatgptServer = chatGptServer(opts.env);
  const signInFetch = (opts.fetch ?? fetchModelServer) as Fetch;
  const chatgpt = createChatGptSession({ home: opts.home, issuer: chatgptServer.issuer, fetch: signInFetch });

  // Only the running desk renews the ChatGPT sign-in (docs/spec/chatgpt.md,
  // decision 6). Doctor connects with renews false, so this connection then
  // only reads the saved token: a refresh by a process that exits at once
  // could spend the refresh token before the new one is saved.
  let renews = true;

  // The one place a request's credential is chosen (docs/spec/chatgpt.md,
  // decision 5). Both share OpenAI's address, so the ChatGPT endpoint gets only
  // the sign-in's token, never a key or OPENAI_API_KEY, and every other kind
  // only its key. refresh: after a 401, a new token first.
  async function credentialFor(endpoint: Endpoint, refresh = false): Promise<string | undefined> {
    if (!usesSignIn(endpoint)) return keyFor(endpoint.baseUrl)?.apiKey;
    try {
      if (!renews) return chatgpt.savedAccessToken();
      return await (refresh ? chatgpt.refresh() : chatgpt.accessToken());
    } catch (err) {
      if (!(err instanceof SignInError)) throw err;
      throw new LlmError(err.message, { retryable: err.outcome === "retry" });
    }
  }
  const hasCredential = (endpoint: Endpoint) => (usesSignIn(endpoint) ? chatgpt.status().signedIn : keyFor(endpoint.baseUrl) !== undefined);
  const openai = createOpenAiProvider({ endpoints: endpointList, hasCredential, credentialFor, signInAddress: chatgptServer.address, fetch: signInFetch, timeoutMs: opts.timeoutMs });

  function endpointStatuses(): EndpointStatus[] {
    return endpointList().map((endpoint) => {
      const checked = lastChecks.get(checkKey(endpoint));
      const warning = unencryptedWarning(endpoint.baseUrl);
      const shown = { ...endpoint, reachable: checked?.reachable ?? null, error: checked?.error ?? null, warning };
      if (usesSignIn(endpoint)) return { ...shown, hasKey: chatgpt.status().signedIn, keySource: "signin" };
      const key = keyFor(endpoint.baseUrl);
      return { ...shown, hasKey: key !== undefined, keySource: key?.source ?? null };
    });
  }

  async function probe(endpoint: Endpoint, apiKey: string | undefined): Promise<Reachability> {
    return probeEndpoint(endpoint, apiKey, opts.fetch ?? fetchModelServer, opts.timeoutMs ?? 3000);
  }

  async function checkEndpointNow(id: string): Promise<string> {
    const endpoint = endpointNamed(id);
    if (!endpoint) return "There is no provider with that id.";
    if (usesSignIn(endpoint)) return SIGN_IN_FIRST;
    const checked = await probe(endpoint, keyFor(endpoint.baseUrl)?.apiKey);
    lastChecks.set(checkKey(endpoint), checked);
    return checked.error ?? "ok";
  }

  // Tries a pasted key against the server before keeping it, as useKeyNow does.
  // Returns why it can't be kept, or null once it is saved.
  async function useEndpointKeyNow(id: string, apiKey: string): Promise<string | null> {
    const endpoint = endpointNamed(id);
    if (!endpoint) return "There is no provider with that id.";
    if (usesSignIn(endpoint)) return SIGN_IN_FIRST;
    if (!keyMayTravel(endpoint.baseUrl)) return KEY_REFUSAL;
    const checked = await probe(endpoint, apiKey);
    if (checked.error) return checked.error;
    lastChecks.set(checkKey(endpoint), checked);
    return saveEndpointKeyNow(endpoint.baseUrl, apiKey);
  }

  // Ollama and LM Studio on their usual ports, that the owner hasn't added yet.
  // Asked only when Settings or the connect screen does, and never under DESK_LLM=fake.
  async function findLocalServers(): Promise<{ kind: EndpointKind; name: string; baseUrl: string }[]> {
    if (opts.forceFake) return [];
    const added = new Set(endpointList().map((endpoint) => endpoint.baseUrl));
    const usual = (["ollama", "lmstudio"] as const).map((kind) => ({ kind, name: PROFILES[kind].name, baseUrl: PROFILES[kind].address! }));
    const answers = await Promise.all(usual.map(async (server) => ({ server, checked: await probe({ ...server, id: server.kind }, undefined) })));
    const running = answers.filter(({ checked }) => checked.reachable && checked.error === null);
    return running.map(({ server }) => server).filter((server) => !added.has(server.baseUrl));
  }

  return {
    llm,
    findLocalServers,
    status: (): ConnectionStatus => ({ ...status, endpoints: endpointStatuses(), chatgpt: { ...chatgpt.status(), testServer: chatgptServer.issuer !== ISSUER } }),
    endpoint: endpointNamed,
    agentSource,
    refreshModels: () => openai.refresh(),
    checkEndpoint: (id: string) => oneAtATime(() => checkEndpointNow(id)),
    useEndpointKey: (id: string, apiKey: string) => oneAtATime(() => useEndpointKeyNow(id, apiKey)),
    // At start-up the running desk starts renewing the ChatGPT sign-in, except
    // under DESK_LLM=fake, where no endpoint is asked. Doctor passes renews false.
    connect: (how = { renews: true }) => {
      renews = how.renews;
      if (renews && !opts.forceFake) chatgpt.start();
      return oneAtATime(connectNow);
    },
    stop: () => chatgpt.stop(),
    // For the sign-in routes and doctor: the session, and where its OAuth and API calls go.
    chatgpt: { session: chatgpt, issuer: chatgptServer.issuer, address: chatgptServer.address, fetch: signInFetch },
    credentialFor,
    useKey: (apiKey: string) => oneAtATime(() => useKeyNow(apiKey)),
    forgetKey: () => oneAtATime(forgetKeyNow),
    keyFor,
    saveEndpointKey: (address: string, apiKey: string) => oneAtATime(() => saveEndpointKeyNow(address, apiKey)),
    forgetEndpointKey: (address: string) => oneAtATime(() => forgetEndpointKeyNow(address)),
  };
}
