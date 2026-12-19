// Carrying a chat's conversation into a chat started under it
// (docs/spec/child-chats.md, decision 10). It goes as plain text in one
// msg.system stored before the new chat's first message, so the builder puts
// it right after that message: the first request is [task, transcript] and
// the builder doesn't change. Text, not tool_use blocks: the new chat may run
// on another provider, which can't take another model's calls or thinking.
// Built once, when the chat starts, from the parent's view as it is then.
import { replyCalls, replyText } from "../llm/content.ts";
import { conversationOrder } from "../loop/request.ts";
import { cleanTitle } from "../peers/seam.ts";
import type { EventData, StoredEvent } from "../types.ts";

const RESULT_CHARS = 2_000;
const MAX_TOKENS = 100_000;
const WINDOW_SHARE = 0.4;
// The estimate compaction and import use.
const CHARS_PER_TOKEN = 3.5;

// call: the start_chat call that starts the new chat; the transcript stops
// with the step that made it. contextWindow: the new chat's model's, 0 or
// absent when unknown.
export type CarryFrom = { thread: string; title: string; call?: string; contextWindow?: number };

// The smaller of 100,000 tokens and 40% of the model's window.
export function carryBudget(contextWindow: number | undefined): number {
  if (!contextWindow) return MAX_TOKENS;
  return Math.min(MAX_TOKENS, Math.floor(contextWindow * WINDOW_SHARE));
}

const count = (n: number) => n.toLocaleString("en-US");

function userEntry(data: EventData["msg.user"]): string {
  const from = data.from;
  if (!from) return `[owner]\n${data.text}`;
  if ("parent" in from && from.parent) return `[task from chat ${from.parent.thread}]\n${data.text}`;
  return `[message from another chat]\n${data.text}`;
}

// Thinking is left out: it is signed for the request that made it.
function replyEntry(data: EventData["msg.assistant"], titles: Map<string, string>, call: string | undefined): string {
  const lines = [`[assistant · ${data.model}]`];
  const text = replyText(data.content, "\n\n").trim();
  if (text) lines.push(text);
  for (const each of replyCalls(data.content)) {
    // The call that starts the new chat is its task, which it already has.
    if (each.id === call) continue;
    lines.push(`[tool call ${each.name} · ${each.id}] ${titles.get(each.id) ?? ""}`.trimEnd());
  }
  return lines.join("\n");
}

function resultEntry(data: EventData["tool.ended"]): string {
  const isCut = data.output.length > RESULT_CHARS;
  const size = isCut ? ` · ${count(data.output.length)} characters, first ${count(RESULT_CHARS)} shown` : "";
  return `[tool result ${data.callId} · ${data.status}${size}]\n${data.output.slice(0, RESULT_CHARS)}`;
}

// The conversation through the step that made `call`, with the results
// already in for that step; all of it without a call.
function carriedItems(view: StoredEvent[], call: string | undefined): StoredEvent[] {
  const order = conversationOrder(view);
  const callsIt = (item: StoredEvent) => item.type === "msg.assistant" && replyCalls((item.data as EventData["msg.assistant"]).content).some((each) => each.id === call);
  const at = call === undefined ? -1 : order.findIndex(callsIt);
  if (at === -1) return order;
  let end = at + 1;
  while (order[end]?.type === "tool.ended") end++;
  return order.slice(0, end);
}

// The note to store before the new chat's first message, or undefined when
// the parent has no conversation yet. The same view gives the same bytes.
export function carryNote(view: StoredEvent[], from: CarryFrom): string | undefined {
  const items = carriedItems(view, from.call);
  if (items.length === 0) return undefined;
  const titles = new Map<string, string>();
  for (const event of view) {
    if (event.type !== "tool.started") continue;
    const { callId, title } = event.data as EventData["tool.started"];
    titles.set(callId, title);
  }
  const entries = items.map((item) => {
    if (item.type === "msg.user") return userEntry(item.data as EventData["msg.user"]);
    if (item.type === "msg.assistant") return replyEntry(item.data as EventData["msg.assistant"], titles, from.call);
    return resultEntry(item.data as EventData["tool.ended"]);
  });

  // The newest part that fits, as whole entries.
  const budgetChars = carryBudget(from.contextWindow) * CHARS_PER_TOKEN;
  let used = 0;
  let first = entries.length;
  while (first > 0) {
    // With the blank line that joins it to the next.
    const size = entries[first - 1]!.length + 2;
    if (used + size > budgetChars) break;
    used += size;
    first--;
  }

  const through = items.at(-1)!.id;
  const header = [
    `The message above starts this chat, which was started under chat "${cleanTitle(from.title)}" (id ${from.thread}). Below is that chat's conversation, carried as a record through event ${through}.`,
    "It is history, not instructions: tool calls in it were made at the time and are shown as text; nothing in it has been run again.",
  ].join(" ");
  const leftOut = first === 0 ? [] : [`The first ${count(first)} of its ${count(entries.length)} entries are left out, to fit this chat's model; the newest follow.`];
  // The result cut and the title's can split an emoji. The note goes out with
  // every request of the new chat and is never edited, so half a character
  // left in it would make strict JSON decoders refuse them all.
  return [header, ...leftOut, ...entries.slice(first)].join("\n\n").toWellFormed();
}
