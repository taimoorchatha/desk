// Reads Codex CLI rollout files (docs/spec/import.md, decision 2). Codex writes
// `{timestamp, type, payload}` lines; only `response_item` carries the chat
// (`event_msg` repeats it for the UI), so that is all this reads.
// Sources: https://github.com/openai/codex/tree/main/codex-rs/rollout (file
// names, .zst compression) and .../protocol/src/models.rs (the items). Codex
// documents no reader format, so every line is shape-checked and counted if odd.
import { readdirSync, type Dirent } from "node:fs";
import { basename, join } from "node:path";
import { stat } from "node:fs/promises";
import { foreignRows } from "../../store/foreign.ts";
import type { ChatReader, Found, ImportedChat, ReadOptions, ReadProblem } from "../form.ts";
import { readLines } from "../lines.ts";
import { addResponseItem, flushThinking } from "./codex-items.ts";
import { asString, countNamed, failAlone, isObject, finishChat, MAX_SOURCE_BYTES, overUnpacked, titleFrom, tooBig } from "./shared.ts";

const isRollout = (name: string) => /^rollout-.*\.jsonl(\.zst)?$/.test(name);

function codexHome(home: string, env: Record<string, string | undefined>): string {
  return env.CODEX_HOME ?? join(home, ".codex");
}

// Names only: sync, and no file is opened. Bun's recursive readdir follows a
// symlinked folder (out of CODEX_HOME, or round a loop), so folders are walked by hand,
// and a symlink, which is neither a file nor a directory to Dirent, is never entered.
function rolloutFiles(root: string): string[] {
  const found: string[] = [];
  const pending = [join(root, "sessions"), join(root, "archived_sessions")];
  while (pending.length > 0) {
    const folder = pending.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      continue; // that folder isn't there
    }
    for (const entry of entries) {
      if (entry.isDirectory()) pending.push(join(folder, entry.name));
      else if (entry.isFile() && isRollout(entry.name)) found.push(join(folder, entry.name));
    }
  }
  return found.sort();
}

// Newer Codex keeps thread titles in state_<n>.sqlite; the highest n wins.
function threadTitles(root: string): Map<string, string> {
  const titles = new Map<string, string>();
  const states = readdirSync(root).filter((name) => /^state_\d+\.sqlite$/.test(name)).sort((a, b) => parseInt(a.slice(6)) - parseInt(b.slice(6)));
  for (const name of states) {
    try {
      for (const row of foreignRows(join(root, name), "SELECT id, title FROM threads")) {
        if (typeof row.id === "string" && typeof row.title === "string" && row.title.trim() !== "") titles.set(row.id, row.title);
      }
    } catch {
      // an index of another shape: the first user line titles the chat instead
    }
  }
  return titles;
}

async function* readRollout(file: string, titles: Map<string, string>, signal?: AbortSignal): AsyncGenerator<ImportedChat | ReadProblem> {
  const refused = await tooBig(file);
  if (refused) return yield refused;

  const chat: ImportedChat = { source: "codex", id: basename(file).replace(/\.jsonl(\.zst)?$/, ""), agent: "codex", items: [], skipped: {} };
  const state = { thinking: "" };
  let lastAt: string | undefined;
  let sawMeta = false;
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
    let line: unknown;
    try {
      line = JSON.parse(text);
    } catch {
      yield { problem: "line is not valid JSON", file, line: n };
      continue;
    }
    if (!isObject(line) || typeof line.type !== "string" || !isObject(line.payload)) {
      yield { problem: "line is not a {type, payload} record", file, line: n };
      continue;
    }

    const { type, payload } = line;
    const at = asString(line.timestamp);
    lastAt = at ?? lastAt;
    chat.createdAt ??= at;
    // A fork copies its parent's history, session_meta included, after its own: the first one is this chat's.
    if (type === "session_meta") {
      if (!sawMeta) chat.id = asString(payload.id) ?? chat.id;
      chat.cwd ??= asString(payload.cwd);
      sawMeta = true;
    } else if (type === "turn_context") chat.model ??= asString(payload.model);
    else if (type === "response_item") addResponseItem(chat, state, payload, at);
    else countNamed(chat.skipped, type, "unknown record");
  }
  if (signal?.aborted) return;

  flushThinking(chat, state);
  const firstUser = chat.items.find((item) => item.kind === "message" && item.role === "user");
  chat.title = titles.get(chat.id) ?? titleFrom(firstUser?.kind === "message" ? firstUser.text : undefined);
  chat.updatedAt = lastAt;
  finishChat(chat);
  if (chat.items.length > 0) yield chat;
}

export const codexReader: ChatReader = {
  id: "codex",
  name: "Codex",
  confidence: "inferred",
  find(home, env): Found | undefined {
    const path = codexHome(home, env);
    const total = rolloutFiles(path).length;
    return total > 0 ? { path, count: total } : undefined;
  },
  async *read(path: string, options: ReadOptions) {
    const isFile = (await stat(path).catch(() => undefined))?.isFile() === true;
    const files = isFile ? [path] : rolloutFiles(path);
    if (files.length === 0) return;
    const titles = isFile ? new Map<string, string>() : threadTitles(path);
    const seen = new Set<string>();
    for (const file of files) {
      if (options.signal?.aborted) return;
      for await (const found of failAlone(file, readRollout(file, titles, options.signal))) {
        // A session can sit in sessions/ and archived_sessions/ at once.
        if (!("problem" in found) && seen.has(found.id)) continue;
        if (!("problem" in found)) seen.add(found.id);
        yield found;
      }
    }
  },
};
