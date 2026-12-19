// One node of a ChatGPT export's conversation, turned into the common form's
// items. OpenAI documents no field names for the export; these are the ones
// found in real exports (spec import.md, sources CG1 to CG3), so each is checked.
import { extname } from "node:path";
import type { FileRef, ImportedChat, ImportedItem } from "../form.ts";
import { asString, count, isObject, toJson } from "./shared.ts";

type Rec = Record<string, unknown>;

export type Walk = { thinking: string; lastCall: string | undefined; files: Map<string, string> };

const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml" };

// An image asset is named by an id (`file-service://file-abc`); the export keeps
// its bytes in a file whose name starts with that id.
function imageOf(part: Rec, walk: Walk): FileRef {
  const pointer = asString(part.asset_pointer) ?? "";
  const id = pointer.split("://")[1] ?? pointer;
  const file = id === "" ? undefined : [...walk.files.entries()].find(([name]) => name.startsWith(id));
  const mime = MIME[extname(file?.[0] ?? "").toLowerCase()] ?? "application/octet-stream";
  return { name: file?.[0] ?? id, mime, from: file ? { path: file[1] } : { missing: pointer } };
}

function thoughtsOf(content: Rec): string {
  if (typeof content.content === "string") return content.content; // reasoning_recap
  const thoughts = Array.isArray(content.thoughts) ? content.thoughts.filter(isObject) : [];
  return thoughts.map((thought) => asString(thought.content) ?? asString(thought.summary) ?? "").filter(Boolean).join("\n");
}

export function nodeItems(message: Rec, chat: ImportedChat, walk: Walk): ImportedItem[] {
  const role = asString((message.author as Rec | undefined)?.role);
  const content = isObject(message.content) ? message.content : {};
  const type = asString(content.content_type);
  const metadata = isObject(message.metadata) ? message.metadata : {};
  if (metadata.is_visually_hidden_from_conversation === true) {
    count(chat.skipped, "hidden message");
    return [];
  }
  const id = asString(message.id) ?? `node-${chat.items.length}`;
  const seconds = typeof message.create_time === "number" ? message.create_time : undefined;
  const at = seconds === undefined ? undefined : new Date(seconds * 1000).toISOString();
  const parts = Array.isArray(content.parts) ? content.parts : [];
  const texts = parts.filter((part) => typeof part === "string") as string[];
  const text = (type === "text" || type === "multimodal_text" ? texts.join("\n") : asString(content.text)) ?? "";

  if (type === "thoughts" || type === "reasoning_recap") {
    walk.thinking += (walk.thinking ? "\n" : "") + thoughtsOf(content);
    return [];
  }
  if (type === "code") {
    walk.lastCall = id;
    return [{ kind: "call", id, name: asString(message.recipient) ?? "code", input: toJson({ code: text }), at }];
  }
  if (type === "execution_output") return [{ kind: "result", call: walk.lastCall ?? id, status: "completed", output: text, at }];
  if (type === "tether_quote" || type === "tether_browsing_display") {
    const output = [asString(content.title), asString(content.url), text].filter(Boolean).join("\n");
    return [{ kind: "call", id: `browse-${id}`, name: "browse", input: "{}", at }, { kind: "result", call: `browse-${id}`, status: "completed", output, at }];
  }
  if (type !== "text" && type !== "multimodal_text") {
    count(chat.skipped, `${type ?? "unknown"} content`);
    return [];
  }

  const files = parts.filter(isObject).filter((part) => part.content_type === "image_asset_pointer").map((part) => imageOf(part, walk));
  if (text === "" && files.length === 0) return [];
  if (role === "tool" && files.length === 0) {
    count(chat.skipped, "tool message");
    return [];
  }
  // A tool's picture (an image the assistant drew) is shown as the assistant's, without the tool's note.
  const speaker = role === "user" ? "user" : role === "system" ? "system" : "assistant";
  const thinking = speaker === "assistant" ? walk.thinking : "";
  if (speaker === "assistant") walk.thinking = "";
  return [{ kind: "message", role: speaker, text: role === "tool" ? "" : text, at, id, model: asString(metadata.model_slug), ...(thinking && { thinking }), ...(files.length > 0 && { files }) }];
}
