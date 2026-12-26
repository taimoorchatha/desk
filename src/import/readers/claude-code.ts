// Reads Claude Code's own session files (docs/spec/import.md, decision 2): the
// chat is the chain from the newest record up `parentUuid`. Anthropic says these
// records change between versions, so each is checked before it is trusted and
// what isn't understood is counted, never fatal.
// Sources: where transcripts live, https://code.claude.com/docs/en/sessions#where-transcripts-are-stored ;
// retention and set-aside files, https://code.claude.com/docs/en/claude-directory . The record
// fields are not documented by Anthropic and were read from the structure of real files.
import { basename, join } from "node:path";
import { readdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import type { ChatReader, Env, Found, ImportedChat, ReadOptions, ReadProblem } from "../form.ts";
import { readLines } from "../lines.ts";
import { assistantItems, mergeReplies, userItems, type Rec } from "./claude-code-items.ts";
import { asString, count, failAlone, isObject, finishChat, listFiles, listFolders, titleFrom, tooBig } from "./shared.ts";

const isSetAside = (file: string) => file.includes(".orphaned-") || file.includes(".superseded-");
const isSession = (file: string) => file.endsWith(".jsonl") && !isSetAside(file);

function root(home: string, env: Env): string {
  return env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, "projects") : join(home, ".claude", "projects");
}

async function sessionFiles(path: string): Promise<string[]> {
  const info = await stat(path).catch(() => undefined);
  if (info?.isFile()) return [path];
  const direct = await listFiles(path);
  const nested = await Promise.all((await listFolders(path)).map(listFiles));
  return [...direct, ...nested.flat()].filter(isSession).sort();
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// `links` holds every record that has a uuid, whatever its type: Claude Code 2.1
// puts progress, attachment and meta records inside the parentUuid chain, so a
// walk that knew only the turns would stop at the first one.
function chainOf(records: Rec[], links: Map<string, Rec>, chat: ImportedChat): Rec[] {
  const newest = records.findLast((record) => record.type === "user" || record.type === "assistant");
  const walked: Rec[] = [];
  const seen = new Set<string>();
  // A compaction cuts parentUuid but keeps the thread in logicalParentUuid.
  for (let at = newest; at; at = links.get(asString(at.parentUuid) ?? asString(at.logicalParentUuid) ?? "")) {
    const id = asString(at.uuid);
    if (id && seen.has(id)) break;
    if (id) seen.add(id);
    walked.push(at);
  }
  walked.reverse();
  const onChain = new Set(walked);
  for (const record of records) if ((record.type === "user" || record.type === "assistant") && !onChain.has(record)) count(chat.skipped, "branch");
  const isKept = new Set(records);
  return walked.filter((record) => isKept.has(record));
}

async function* readSession(file: string, signal?: AbortSignal): AsyncGenerator<ImportedChat | ReadProblem> {
  const refused = await tooBig(file);
  if (refused) return yield refused;

  // Claude Code is what desk's Claude Agent runs (src/agents/profiles/claude.ts).
  const chat: ImportedChat = { source: "claude-code", id: basename(file, ".jsonl"), agent: "claude-code", items: [], skipped: {} };
  const records: Rec[] = [];
  const links = new Map<string, Rec>();
  let summary: string | undefined;
  for await (const { n, text } of readLines(file, signal)) {
    if (text === undefined) {
      yield { problem: "line is over 16 MB", file, line: n };
      continue;
    }
    if (text.trim() === "") continue;
    const json = parseJson(text);
    if (!isObject(json) || typeof json.type !== "string") {
      yield { problem: "line is not a JSON record with a type", file, line: n };
      continue;
    }

    // A stub is enough for a record that is not kept: only its parent is followed.
    const uuid = asString(json.uuid);
    if (uuid) links.set(uuid, { uuid, parentUuid: json.parentUuid, logicalParentUuid: json.logicalParentUuid });
    const isTurn = json.type === "user" || json.type === "assistant";
    if (json.type === "summary") summary = asString(json.summary) ?? summary;
    else if (json.isSidechain === true) count(chat.skipped, "sidechain");
    else if (json.isMeta === true) count(chat.skipped, "meta record");
    else if (isTurn && !isObject(json.message)) yield { problem: `${json.type} record has no message`, file, line: n };
    else if (isTurn || json.type === "system") {
      records.push(json);
      if (uuid) links.set(uuid, json);
    }
    else count(chat.skipped, json.type === "file-history-snapshot" ? "file-history-snapshot" : "unknown record");
  }
  if (signal?.aborted) return;

  const chain = chainOf(records, links, chat);
  for (const group of mergeReplies(chain)) {
    const first = group[0]!;
    if (first.type === "system") count(chat.skipped, "system record");
    else chat.items.push(...(first.type === "user" ? userItems(first, chat) : assistantItems(group, chat)));
  }
  const firstUser = chat.items.find((item) => item.kind === "message" && item.role === "user");
  const stamped = chain.filter((record) => asString(record.timestamp));
  chat.title = summary ?? titleFrom(firstUser?.kind === "message" ? firstUser.text : undefined);
  chat.cwd = asString(chain.find((record) => asString(record.cwd))?.cwd);
  chat.createdAt = asString(stamped[0]?.timestamp);
  chat.updatedAt = asString(stamped[stamped.length - 1]?.timestamp);
  const replies = chat.items.filter((item) => item.kind === "message" && item.role === "assistant");
  chat.model = replies.map((item) => (item.kind === "message" ? item.model : undefined)).find((model) => model && model !== "<synthetic>");
  finishChat(chat);
  if (chat.items.length > 0) yield chat;
}

// Counts session files by name only: no file is opened.
function countSessions(path: string): number {
  try {
    const folders = readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    return folders.reduce((total, folder) => total + readdirSync(join(path, folder.name)).filter(isSession).length, 0);
  } catch {
    return 0;
  }
}

export const claudeCodeReader: ChatReader = {
  id: "claude-code",
  name: "Claude Code",
  confidence: "inferred",
  find(home, env): Found | undefined {
    const path = root(home, env);
    const total = countSessions(path);
    return total > 0 ? { path, count: total } : undefined;
  },
  async *read(path: string, options: ReadOptions) {
    for (const file of await sessionFiles(path)) {
      if (options.signal?.aborted) return;
      yield* failAlone(file, readSession(file, options.signal));
    }
  },
};
