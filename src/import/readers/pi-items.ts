// A pi or oh-my-pi session entry turned into the common form's items.
// Message shapes: https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/message-types.md
// oh-my-pi's blob references: https://github.com/can1357/oh-my-pi/blob/main/docs/blob-artifact-architecture.md
import { join } from "node:path";
import type { FileRef, ImportedChat, ImportedItem } from "../form.ts";
import { asString, count, countNamed, isObject, toJson } from "./shared.ts";

export type Entry = Record<string, unknown>;
type Block = Record<string, unknown>;

const BLOB = /^blob:sha256:([0-9a-f]{64})$/;

function blocksOf(content: unknown): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content.filter(isObject) : [];
}

// An image is inline base64, or (oh-my-pi) a hash of a file in its blob folder.
function imageOf(block: Block, blobs: string | undefined): FileRef | undefined {
  const data = asString(block.data);
  if (data === undefined) return undefined;
  const mime = asString(block.mimeType) ?? "image/png";
  const hash = BLOB.exec(data)?.[1];
  if (hash === undefined) return { name: "image", mime, from: { base64: data } };
  return { name: "image", mime, from: blobs ? { path: join(blobs, hash) } : { missing: data } };
}

function textOf(blocks: Block[]): string {
  return blocks.filter((block) => block.type === "text").map((block) => asString(block.text) ?? "").join("\n");
}

function summaryNote(text: string, at: string | undefined): ImportedItem {
  return { kind: "message", role: "system", text, at };
}

function failed(message: Entry): boolean {
  const hasExitCode = typeof message.exitCode === "number";
  return message.cancelled === true || (hasExitCode && message.exitCode !== 0);
}

export function entryItems(entry: Entry, chat: ImportedChat, blobs: string | undefined): ImportedItem[] {
  const at = asString(entry.timestamp);
  const type = asString(entry.type);
  if (type === "compaction") return [summaryNote(`Earlier in this chat, summarized when it was compacted:\n${asString(entry.summary) ?? ""}`, at)];
  if (type === "branch_summary") return [summaryNote(`Summary of another branch of this chat:\n${asString(entry.summary) ?? ""}`, at)];
  if (type === "session_info") return []; // its name is the chat's title, read by the caller
  if (type !== "message" || !isObject(entry.message)) {
    countNamed(chat.skipped, type, "unknown entry");
    return [];
  }

  const message = entry.message;
  const role = asString(message.role);
  const blocks = blocksOf(message.content);
  if (role === "user") {
    const files = blocks.filter((block) => block.type === "image").map((block) => imageOf(block, blobs)).filter((file) => file !== undefined);
    return [{ kind: "message", role: "user", text: textOf(blocks), at, id: asString(entry.id), ...(files.length > 0 && { files }) }];
  }
  if (role === "assistant") {
    const thinking = blocks.filter((block) => block.type === "thinking").map((block) => asString(block.thinking) ?? "").join("\n");
    const calls: ImportedItem[] = blocks.filter((block) => block.type === "toolCall").map((block) => ({ kind: "call", id: asString(block.id) ?? "", name: asString(block.name) ?? "unknown", input: toJson(block.arguments), at }));
    const text = textOf(blocks);
    const reply: ImportedItem[] = text || thinking ? [{ kind: "message", role: "assistant", text, at, id: asString(entry.id), model: asString(message.model), ...(thinking && { thinking }) }] : [];
    return [...reply, ...calls];
  }
  if (role === "toolResult") {
    if (blocks.some((block) => block.type === "image")) count(chat.skipped, "image");
    return [{ kind: "result", call: asString(message.toolCallId) ?? "", status: message.isError === true ? "error" : "completed", output: textOf(blocks), at }];
  }
  if (role === "bashExecution") {
    const id = `bash-${asString(entry.id) ?? chat.items.length}`;
    return [
      { kind: "call", id, name: "bash", input: toJson({ command: message.command }), at },
      { kind: "result", call: id, status: failed(message) ? "error" : "completed", output: asString(message.output) ?? "", at },
    ];
  }
  if (role === "compactionSummary" || role === "branchSummary") return [summaryNote(asString(message.summary) ?? "", at)];
  countNamed(chat.skipped, role, "unknown message", "message");
  return [];
}
