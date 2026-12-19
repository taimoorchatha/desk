// A Claude Code chain turned into the common form's items: the owner's messages,
// one assistant message per reply (its split records merged), calls and results.
import type { ImportedChat, ImportedItem } from "../form.ts";
import { asString, count, isObject, toJson } from "./shared.ts";

export type Rec = Record<string, unknown>;
type Block = Record<string, unknown>;
type FileList = NonNullable<Extract<ImportedItem, { kind: "message" }>["files"]>;

function blocksOf(content: unknown): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content.filter(isObject) : [];
}

function resultText(content: unknown): string {
  return blocksOf(content).map((block) => (block.type === "text" ? (asString(block.text) ?? "") : `[${asString(block.type) ?? "unknown"} block]`)).join("\n");
}

// One assistant reply is stored as one record per block, all sharing message.id.
export function mergeReplies(chain: Rec[]): Rec[][] {
  const groups: Rec[][] = [];
  for (const record of chain) {
    const last = groups[groups.length - 1];
    const id = asString((record.message as Rec | undefined)?.id);
    const sameReply = last && id && record.type === "assistant" && last[0]!.type === "assistant" && asString((last[0]!.message as Rec).id) === id;
    if (sameReply) last.push(record);
    else groups.push([record]);
  }
  return groups;
}

export function userItems(record: Rec, chat: ImportedChat): ImportedItem[] {
  const items: ImportedItem[] = [];
  const at = asString(record.timestamp);
  const role = record.isCompactSummary === true ? "system" : "user";
  let text = "";
  const files: FileList = [];
  const flush = () => {
    if (text !== "" || files.length > 0) items.push({ kind: "message", role, text, at, id: asString(record.uuid), ...(files.length > 0 && { files: [...files] }) });
    text = "";
    files.length = 0;
  };
  for (const block of blocksOf((record.message as Rec).content)) {
    if (block.type === "text") text += (text ? "\n" : "") + (asString(block.text) ?? "");
    else if (block.type === "tool_result") {
      flush();
      items.push({ kind: "result", call: asString(block.tool_use_id) ?? "", status: block.is_error === true ? "error" : "completed", output: resultText(block.content), at });
    } else if (block.type === "image" && isObject(block.source) && typeof block.source.data === "string") {
      files.push({ name: "image", mime: asString(block.source.media_type) ?? "image/png", from: { base64: block.source.data } });
    } else count(chat.skipped, `${asString(block.type) ?? "unknown"} block`);
  }
  flush();
  return items;
}

export function assistantItems(group: Rec[], chat: ImportedChat): ImportedItem[] {
  const first = group[0]!;
  const message = first.message as Rec;
  const model = asString(message.model);
  let text = "";
  let thinking = "";
  const calls: ImportedItem[] = [];
  for (const record of group) {
    for (const block of blocksOf((record.message as Rec).content)) {
      if (block.type === "text") text += (text ? "\n" : "") + (asString(block.text) ?? "");
      else if (block.type === "thinking") thinking += asString(block.thinking) ?? "";
      else if (block.type === "tool_use") calls.push({ kind: "call", id: asString(block.id) ?? "", name: asString(block.name) ?? "unknown", input: toJson(block.input), at: asString(record.timestamp) });
      else count(chat.skipped, `${asString(block.type) ?? "unknown"} block`);
    }
  }
  const reply: ImportedItem[] = text || thinking ? [{ kind: "message", role: "assistant", text, at: asString(first.timestamp), id: asString(message.id), model, ...(thinking && { thinking }) }] : [];
  return [...reply, ...calls];
}
