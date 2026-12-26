// Reads Kiro CLI's local database (docs/spec/import.md, decision 2): table
// `conversations(key, value)`, one row per folder, `value` JSON in the shape of
// the Amazon Q CLI that Kiro CLI came from. Kiro CLI is closed source, so the
// shape comes from that tool's source (enums are serde's externally tagged
// form, `{"Prompt": {...}}`), and every row is checked before it is trusted:
// https://github.com/aws/amazon-q-developer-cli/blob/main/crates/chat-cli/src/cli/chat/message.rs
// and .../conversation.rs. Only the `conversations` table is queried: never `auth_kv`.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { foreignRows } from "../../store/foreign.ts";
import { KIRO_DEFAULT_PROFILE } from "../agent.ts";
import type { ChatReader, Found, ImportedChat, ImportedItem, ReadOptions, ReadProblem } from "../form.ts";
import { asString, count, isObject, finishChat, titleFrom, toJson } from "./shared.ts";

type Rec = Record<string, unknown>;

const LISTING = "SELECT key, value FROM conversations";

function candidates(home: string, env: Record<string, string | undefined>): string[] {
  const kiroHome = env.KIRO_HOME ? [join(env.KIRO_HOME, "data.sqlite3")] : [];
  return [...kiroHome, join(home, "Library", "Application Support", "kiro-cli", "data.sqlite3"), join(home, ".local", "share", "kiro-cli", "data.sqlite3")];
}

// A tool result is a list of {"Text": "..."} and {"Json": value} blocks.
function resultText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  return blocks.map((block) => (isObject(block) ? (asString(block.Text) ?? toJson(block.Json)) : "")).join("\n");
}

function userItems(user: Rec, at: string | undefined): ImportedItem[] {
  const content = isObject(user.content) ? user.content : {};
  const prompt = isObject(content.Prompt) ? content.Prompt : undefined;
  const results = [content.ToolUseResults, content.CancelledToolUses].find(isObject) as Rec | undefined;
  const items: ImportedItem[] = [];
  for (const result of Array.isArray(results?.tool_use_results) ? results.tool_use_results.filter(isObject) : []) {
    const failed = String(result.status).toLowerCase() === "error" || content.CancelledToolUses !== undefined;
    items.push({ kind: "result", call: asString(result.tool_use_id) ?? "", status: failed ? "error" : "completed", output: resultText(result.content), at });
  }
  const text = asString(prompt?.prompt) ?? asString(results?.prompt);
  return text ? [...items, { kind: "message", role: "user", text, at }] : items;
}

function assistantItems(assistant: Rec): ImportedItem[] {
  const reply = isObject(assistant.Response) ? assistant.Response : isObject(assistant.ToolUse) ? assistant.ToolUse : undefined;
  if (!reply) return [];
  const text = asString(reply.content) ?? "";
  const message: ImportedItem[] = text ? [{ kind: "message", role: "assistant", text, id: asString(reply.message_id) }] : [];
  const uses = Array.isArray(reply.tool_uses) ? reply.tool_uses.filter(isObject) : [];
  return [...message, ...uses.map((use): ImportedItem => ({ kind: "call", id: asString(use.id) ?? "", name: asString(use.name) ?? "unknown", input: toJson(use.args) }))];
}

function readRow(key: string, value: unknown): ImportedChat | string {
  let conversation: unknown;
  try {
    conversation = JSON.parse(String(value));
  } catch {
    return "the value is not valid JSON";
  }
  if (!isObject(conversation) || !Array.isArray(conversation.history)) return "the value has no history";

  const chat: ImportedChat = { source: "kiro", id: asString(conversation.conversation_id) ?? key, cwd: key, items: [], skipped: {} };
  // Real databases hold a string or null; the Amazon Q source has a list whose first item is the text.
  const summaryField = conversation.latest_summary;
  const summary = Array.isArray(summaryField) ? asString(summaryField[0]) : asString(summaryField);
  if (summary) chat.items.push({ kind: "message", role: "system", text: `Summary Kiro kept of the earlier part of this chat:\n${summary}` });
  for (const entry of conversation.history) {
    // Real databases store an entry as a [user, assistant] pair; the Amazon Q source as {user, assistant}.
    const [user, assistant] = Array.isArray(entry) ? entry : isObject(entry) ? [entry.user, entry.assistant] : [];
    if (!isObject(user) || !isObject(assistant)) {
      count(chat.skipped, "unknown history entry");
      continue;
    }
    const at = asString(user.timestamp);
    chat.createdAt ??= at;
    chat.updatedAt = at ?? chat.updatedAt;
    chat.items.push(...userItems(user, at), ...assistantItems(assistant));
  }
  if (conversation.transcript !== undefined) count(chat.skipped, "transcript copy");
  const info = isObject(conversation.model_info) ? conversation.model_info : {};
  chat.model = asString(info.model_id) ?? asString(info.model_name) ?? asString(conversation.model);
  // The named agent the chat ran as: the context manager takes its
  // current_profile from the agent's name (Amazon Q CLI, context.rs, from_agent).
  const contextManager = isObject(conversation.context_manager) ? conversation.context_manager : {};
  const named = asString(contextManager.current_profile);
  const isNamed = named !== undefined && named !== "" && named !== KIRO_DEFAULT_PROFILE;
  chat.agent = isNamed ? `kiro:${named}` : "kiro";
  const firstUser = chat.items.find((item) => item.kind === "message" && item.role === "user");
  chat.title = titleFrom(firstUser?.kind === "message" ? firstUser.text : undefined);
  finishChat(chat);
  if (chat.items.length === 0 && conversation.history.length > 0) return "none of its history entries could be read";
  return chat;
}

// One row that throws must not end the rows after it.
function readRowAlone(key: string, value: unknown): ImportedChat | string {
  try {
    return readRow(key, value);
  } catch (err) {
    return `it could not be read (${err instanceof Error ? err.message : String(err)})`;
  }
}

export const kiroReader: ChatReader = {
  id: "kiro",
  name: "Kiro CLI",
  confidence: "inferred",
  find(home, env): Found | undefined {
    const path = candidates(home, env).find(existsSync);
    if (!path) return undefined;
    try {
      const [row] = foreignRows(path, "SELECT count(*) AS n FROM conversations");
      return typeof row?.n === "number" && row.n > 0 ? { path, count: row.n } : undefined;
    } catch {
      return undefined;
    }
  },
  async *read(path: string, options: ReadOptions): AsyncGenerator<ImportedChat | ReadProblem> {
    try {
      for (const row of foreignRows(path, LISTING)) {
        if (options.signal?.aborted) return;
        const chat = readRowAlone(String(row.key), row.value);
        if (typeof chat === "string") yield { problem: `conversation ${String(row.key)}: ${chat}`, file: path };
        else if (chat.items.length > 0) yield chat;
      }
    } catch (err) {
      yield { problem: `cannot read the database: ${err instanceof Error ? err.message : String(err)}`, file: path };
    }
  },
};
