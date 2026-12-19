// Reads a ChatGPT data export that has been unzipped (docs/spec/import.md,
// decision 2): `conversations.json`, or `conversations-000.json` and so on for
// larger exports. Each conversation keeps its messages as a tree in `mapping`;
// the chat is the walk from `current_node` up `parent`, so regenerated and
// edited branches are counted and left out. OpenAI names no fields (the help
// page, https://help.openai.com/en/articles/7260999, only says "conversations
// in JSON format"), so every shape here is checked, and a conversation that
// doesn't fit is one problem, not a failed import.
import { dirname } from "node:path";
import { readFile, stat } from "node:fs/promises";
import type { ChatReader, ImportedChat, ReadOptions, ReadProblem } from "../form.ts";
import { nodeItems, type Walk } from "./chatgpt-items.ts";
import { asString, count, isObject, limitItems, listFiles, listFolders, tooBig } from "./shared.ts";

type Rec = Record<string, unknown>;

const MAX_EXPORT_FILE_BYTES = 512 * 1024 * 1024;
const isConversations = (name: string) => /(^|\/)conversations(-\d+)?\.json$/.test(name);

// Media sit beside the json files (or one folder down), named after their asset id.
async function mediaIndex(folder: string): Promise<Map<string, string>> {
  const folders = await listFolders(folder);
  const files = [...(await listFiles(folder)), ...(await Promise.all(folders.map(listFiles))).flat()];
  return new Map(files.filter((file) => !file.endsWith(".json") && !file.endsWith(".html")).map((file) => [file.slice(file.lastIndexOf("/") + 1), file]));
}

function walkUp(mapping: Rec, start: string): Rec[] {
  const chain: Rec[] = [];
  const seen = new Set<string>();
  for (let id: string | undefined = start; id && !seen.has(id) && isObject(mapping[id]); id = asString((mapping[id] as Rec).parent)) {
    seen.add(id);
    chain.push(mapping[id] as Rec);
  }
  return chain.reverse();
}

// Without a current_node (older exports), the chat ends at the newest message.
function newestNode(mapping: Rec): string | undefined {
  let newest: { id: string; time: number } | undefined;
  for (const [id, node] of Object.entries(mapping)) {
    const time = isObject(node) && isObject(node.message) ? node.message.create_time : undefined;
    if (typeof time === "number" && (!newest || time >= newest.time)) newest = { id, time };
  }
  return newest?.id;
}

function toIso(seconds: unknown): string | undefined {
  return typeof seconds === "number" && Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : undefined;
}

function readConversation(conversation: Rec, files: Map<string, string>): ImportedChat | string {
  const mapping = conversation.mapping;
  if (!isObject(mapping)) return "it has no mapping of messages";
  const id = asString(conversation.id) ?? asString(conversation.conversation_id);
  if (!id) return "it has no id";

  const chat: ImportedChat = { source: "chatgpt", id, title: asString(conversation.title), createdAt: toIso(conversation.create_time), updatedAt: toIso(conversation.update_time), items: [], skipped: {} };
  const start = asString(conversation.current_node) ?? newestNode(mapping);
  const chain = start ? walkUp(mapping, start) : [];
  const walk: Walk = { thinking: "", lastCall: undefined, files };
  for (const node of chain) if (isObject(node.message)) chat.items.push(...nodeItems(node.message, chat, walk));
  if (walk.thinking) chat.items.push({ kind: "message", role: "assistant", text: "", thinking: walk.thinking });

  const onChain = new Set(chain);
  for (const node of Object.values(mapping)) {
    const role = isObject(node) && isObject(node.message) && isObject(node.message.author) ? node.message.author.role : undefined;
    if (isObject(node) && !onChain.has(node) && (role === "user" || role === "assistant")) count(chat.skipped, "branch");
  }
  chat.model = chat.items.map((item) => (item.kind === "message" ? item.model : undefined)).find(Boolean);
  limitItems(chat);
  return chat;
}

async function* readExport(file: string, files: Map<string, string>, signal?: AbortSignal): AsyncGenerator<ImportedChat | ReadProblem> {
  const refused = await tooBig(file, MAX_EXPORT_FILE_BYTES);
  if (refused) return yield refused;

  let conversations: unknown;
  try {
    conversations = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return yield { problem: "the file is not valid JSON", file };
  }
  if (!Array.isArray(conversations)) return yield { problem: "the file is not a list of conversations", file };

  for (const [index, conversation] of conversations.entries()) {
    if (signal?.aborted) return;
    const chat = isObject(conversation) ? readConversation(conversation, files) : "it is not an object";
    if (typeof chat === "string") yield { problem: `conversation ${index + 1}: ${chat}`, file };
    else if (chat.items.length > 0) yield chat;
  }
}

export const chatgptReader: ChatReader = {
  id: "chatgpt",
  name: "ChatGPT export",
  confidence: "inferred",
  find: () => undefined, // an export the owner downloads; there is no default place to look
  async *read(path: string, options: ReadOptions) {
    const isFile = (await stat(path).catch(() => undefined))?.isFile() === true;
    const folder = isFile ? dirname(path) : path;
    const jsonFiles = isFile ? [path] : (await listFiles(folder)).filter(isConversations).sort();
    const files = await mediaIndex(folder);
    for (const file of jsonFiles) {
      if (options.signal?.aborted) return;
      yield* readExport(file, files, options.signal);
    }
  },
};
