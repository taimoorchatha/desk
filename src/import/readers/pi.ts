// Reads pi and oh-my-pi sessions (docs/spec/import.md, decision 2). Both write
// the documented version 3 format: a `session` header, then entries that form a
// tree by `id` and `parentId`. The chat is the walk from the last entry to the
// root, so other branches are counted and left out.
// Sources: https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/session-format.md
// and https://github.com/can1357/oh-my-pi/blob/main/docs/session.md (a 256-byte `title` line first).
import { readdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ChatReader, Env, Found, ImportedChat, ReadOptions, ReadProblem } from "../form.ts";
import { readLines } from "../lines.ts";
import { entryItems, type Entry } from "./pi-items.ts";
import { asString, count, failAlone, isObject, finishChat, MAX_SOURCE_BYTES, overUnpacked, listFiles, listFolders, titleFrom, tooBig } from "./shared.ts";

type Flavor = { id: string; name: string; sessions: (home: string, env: Env) => string; hasBlobs: boolean };

const isSession = (name: string) => /\.jsonl(\.gz)?$/.test(name);

async function sessionFiles(path: string): Promise<string[]> {
  if ((await stat(path).catch(() => undefined))?.isFile()) return [path];
  const nested = await Promise.all((await listFolders(path)).map(listFiles));
  return [...(await listFiles(path)), ...nested.flat()].filter(isSession).sort();
}

function countSessions(path: string): number {
  try {
    const entries = readdirSync(path, { withFileTypes: true });
    const direct = entries.filter((entry) => entry.isFile() && isSession(entry.name)).length;
    const folders = entries.filter((entry) => entry.isDirectory());
    return folders.reduce((total, folder) => total + readdirSync(join(path, folder.name)).filter(isSession).length, direct);
  } catch {
    return 0;
  }
}

function walkToRoot(entries: Entry[]): Entry[] {
  const byId = new Map<string, Entry>();
  for (const entry of entries) byId.set(entry.id as string, entry);
  const chain: Entry[] = [];
  const seen = new Set<Entry>();
  // `usage` entries are hidden from the tree (they have no place in it), so one can't be its leaf.
  const leaves = entries.filter((entry) => entry.type !== "usage");
  for (let at = leaves[leaves.length - 1]; at && !seen.has(at); at = byId.get(asString(at.parentId) ?? "")) {
    seen.add(at);
    chain.push(at);
  }
  return chain.reverse();
}

async function* readSession(file: string, flavor: Flavor, blobs: string | undefined, signal?: AbortSignal): AsyncGenerator<ImportedChat | ReadProblem> {
  const refused = await tooBig(file);
  if (refused) return yield refused;

  let header: Entry | undefined;
  const entries: Entry[] = [];
  for await (const { n, text, overBudget } of readLines(file, signal, MAX_SOURCE_BYTES)) {
    if (overBudget) {
      yield overUnpacked(file, n);
      break;
    }
    if (text === undefined) {
      yield { problem: "line is over 16 MB", file, line: n };
      continue;
    }
    if (text.trim() === "") continue;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      yield { problem: "line is not valid JSON", file, line: n };
      continue;
    }
    if (!isObject(json) || typeof json.type !== "string") {
      yield { problem: "line is not an entry with a type", file, line: n };
      continue;
    }
    if (json.type === "title") continue; // oh-my-pi's fixed-width title line
    if (json.type === "session") header = json;
    else if (typeof json.id === "string") entries.push(json);
    else yield { problem: "entry has no id", file, line: n };
  }
  if (signal?.aborted) return;
  if (!header) return yield { problem: "no session header, so this is not a pi session", file };
  if (header.version !== 3) yield { problem: "session version is not 3; read as version 3", file };

  const chat: ImportedChat = { source: flavor.id, id: asString(header.id) ?? file, createdAt: asString(header.timestamp), cwd: asString(header.cwd), items: [], skipped: {} };
  const chain = walkToRoot(entries);
  const onChain = new Set(chain);
  for (const entry of entries) if (!onChain.has(entry) && entry.type === "message") count(chat.skipped, "branch");
  for (const entry of chain) chat.items.push(...entryItems(entry, chat, blobs));

  const names = entries.filter((entry) => entry.type === "session_info" && asString(entry.name));
  const firstUser = chat.items.find((item) => item.kind === "message" && item.role === "user");
  chat.title = asString(names.at(-1)?.name) ?? asString(header.title) ?? titleFrom(firstUser?.kind === "message" ? firstUser.text : undefined);
  chat.updatedAt = asString(chain.at(-1)?.timestamp);
  const replies = chat.items.flatMap((item) => (item.kind === "message" && item.role === "assistant" && item.model ? [item.model] : []));
  chat.model = replies[0];
  finishChat(chat);
  if (chat.items.length > 0) yield chat;
}

// Sessions sit at <agent>/sessions/<folder>/<file>, and the blobs at <agent>/blobs.
async function blobsFolder(path: string): Promise<string> {
  const isFile = (await stat(path).catch(() => undefined))?.isFile() === true;
  const agentDir = isFile ? dirname(dirname(dirname(path))) : dirname(path);
  return join(agentDir, "blobs");
}

function makeReader(flavor: Flavor): ChatReader {
  return {
    id: flavor.id,
    name: flavor.name,
    confidence: "documented",
    find(home, env): Found | undefined {
      const path = flavor.sessions(home, env);
      const total = countSessions(path);
      return total > 0 ? { path, count: total } : undefined;
    },
    fileRoot: blobsFolder,
    async *read(path: string, options: ReadOptions) {
      const blobs = flavor.hasBlobs ? await blobsFolder(path) : undefined;
      for (const file of await sessionFiles(path)) {
        if (options.signal?.aborted) return;
        yield* failAlone(file, readSession(file, flavor, blobs, options.signal));
      }
    },
  };
}

export const piReader = makeReader({
  id: "pi",
  name: "pi",
  hasBlobs: false,
  sessions: (home, env) => env.PI_CODING_AGENT_SESSION_DIR ?? join(env.PI_CODING_AGENT_DIR ?? join(home, ".pi", "agent"), "sessions"),
});

export const ohMyPiReader = makeReader({
  id: "oh-my-pi",
  name: "oh-my-pi",
  hasBlobs: true,
  sessions: (home) => join(home, ".omp", "agent", "sessions"),
});
