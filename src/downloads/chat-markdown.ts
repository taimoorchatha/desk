// A whole chat as one Markdown file, for the chat's Download: what was said,
// in order, each message as its source text, and a line for each tool step.
// Pure, with no Bun APIs. Redacted text is already blanked in the events.
import { replyText } from "../llm/content.ts";
import type { EventData, StoredEvent } from "../types.ts";

const SPEAKERS = { user: "You", assistant: "Assistant", system: "Note" };

function part(heading: string, text: string): string {
  return `## ${heading}\n\n${text}`;
}

function partOf(event: StoredEvent): string | null {
  if (event.type === "msg.user") {
    const data = event.data as EventData["msg.user"];
    // desk's own line for a message from elsewhere is not the owner's.
    if (data.from) return null;
    return part("You", data.text);
  }
  if (event.type === "msg.assistant") {
    const text = replyText((event.data as EventData["msg.assistant"]).content, "\n\n");
    return text ? part("Assistant", text) : null;
  }
  if (event.type === "tool.started") {
    return `> Tool: ${(event.data as EventData["tool.started"]).title}`;
  }
  if (event.type === "import.message") {
    const data = event.data as EventData["import.message"];
    if (data.role === "call") return `> Tool: ${data.name ?? "tool"}`;
    if (data.role === "result") return null;
    return part(SPEAKERS[data.role], data.text);
  }
  return null;
}

export function chatMarkdown(title: string, events: StoredEvent[]): string {
  const parts = [`# ${title}`];
  for (const event of events) {
    const text = partOf(event);
    if (text !== null) parts.push(text);
  }
  return `${parts.join("\n\n")}\n`;
}

// The chat's title as a file name: no folder separators or characters a
// system refuses in a name, and never empty.
export function chatFileName(title: string): string {
  const name = title.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, "-").trim().slice(0, 100);
  const isUsable = name !== "" && !name.startsWith(".");
  return `${isUsable ? name : "chat"}.md`;
}
