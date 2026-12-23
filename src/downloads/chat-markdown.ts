// A whole chat as one Markdown file, for the chat's Download: what was said,
// in the order the chat shows it and the model saw it, each message as its
// source text, and a line for each tool step after the reply that ran it.
// Pure, with no Bun APIs. Redacted text is already blanked in the events.
import { replyCalls, replyText } from "../llm/content.ts";
import { threadOrder } from "../loop/order.ts";
import { conversationOrder } from "../loop/request.ts";
import type { EventData, StoredEvent } from "../types.ts";

const SPEAKERS = { user: "You", assistant: "Assistant", system: "Note" };

function part(heading: string, text: string): string {
  return `## ${heading}\n\n${text}`;
}

function userPart(event: StoredEvent): string | null {
  const data = event.data as EventData["msg.user"];
  // desk's own line for a message from elsewhere is not the owner's.
  if (data.from) return null;
  return part("You", data.text);
}

function replyParts(event: StoredEvent, titleOfCall: Map<string, string>): string[] {
  const content = (event.data as EventData["msg.assistant"]).content;
  const text = replyText(content, "\n\n");
  const parts = text ? [part("Assistant", text)] : [];
  for (const call of replyCalls(content)) {
    const title = titleOfCall.get(call.id);
    if (title !== undefined) parts.push(`> Tool: ${title}`);
  }
  return parts;
}

// An imported chat holds only its own messages, which the model never saw as
// desk's, so they keep the order they were read in.
function importedPart(data: EventData["import.message"]): string | null {
  if (data.role === "call") return `> Tool: ${data.name ?? "tool"}`;
  if (data.role === "result") return null;
  return part(SPEAKERS[data.role], data.text);
}

export function chatMarkdown(title: string, events: StoredEvent[]): string {
  const parts: (string | null)[] = [`# ${title}`];
  const logOrder = threadOrder(events);
  const titleOfCall = new Map<string, string>();
  for (const event of logOrder) {
    if (event.type === "import.message") parts.push(importedPart(event.data as EventData["import.message"]));
    if (event.type !== "tool.started") continue;
    const { callId, title: stepTitle } = event.data as EventData["tool.started"];
    if (!titleOfCall.has(callId)) titleOfCall.set(callId, stepTitle);
  }

  // tool.ended is left out: its step's line already follows the reply.
  const said = conversationOrder(events);
  for (const event of said) {
    if (event.type === "msg.user") parts.push(userPart(event));
    if (event.type === "msg.assistant") parts.push(...replyParts(event, titleOfCall));
  }
  // A message still queued behind the running reply hasn't been said yet.
  const placed = new Set(said.map((event) => event.id));
  for (const event of logOrder) {
    const isStillQueued = event.type === "msg.user" && !placed.has(event.id);
    if (isStillQueued) parts.push(userPart(event));
  }
  return `${parts.filter((text) => text !== null).join("\n\n")}\n`;
}

// The chat's title as a file name: no folder separators or characters a
// system refuses in a name, and never empty.
export function chatFileName(title: string): string {
  const name = title.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, "-").trim().slice(0, 100);
  const isUsable = name !== "" && !name.startsWith(".");
  return `${isUsable ? name : "chat"}.md`;
}
