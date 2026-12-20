// What the observer reads (docs/spec/observational-memory.md, decision 5): a
// stretch of the chat's conversation as plain lines, from just after one
// request end through a later one. Pure: the same events give the same bytes.
// Thinking is left out, and long tool text is cut to its head and tail.
import { replyCalls, replyText } from "../llm/content.ts";
import { conversationOrder } from "../loop/request.ts";
import type { EventData, StoredEvent } from "../types.ts";

const HEAD_CHARS = 2000;
const TAIL_CHARS = 1000;

// Every character a reader may take for a line break, as in carry.ts.
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/g;

// Only desk's labels start at the margin, as in carry.ts. What was said or
// printed is indented, so a line in it that reads "[owner · 09:15]" or
// "Date:" can't pose as desk's own, and the observer never files a file's,
// a page's or another chat's words as the owner's.
export function indented(text: string): string {
  return text
    .split(LINE_BREAK)
    .map((line) => `  ${line}`)
    .join("\n");
}

// JSON.stringify leaves U+2028 and U+2029 unescaped.
const oneLine = (text: string) => text.replace(LINE_BREAK, " ");

const pad = (n: number) => String(n).padStart(2, "0");

// The owner's local day and time of an event, from its own clock stamp.
function stampOf(event: StoredEvent): { day: string; time: string } {
  const date = new Date(Number(event.at.slice(0, 13)));
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return { day, time: `${pad(date.getHours())}:${pad(date.getMinutes())}` };
}

// The head and the tail, where a command's start and its outcome usually are.
function headAndTail(text: string): { text: string; note: string } {
  if (text.length <= HEAD_CHARS + TAIL_CHARS) return { text, note: "" };
  const cut = `${text.slice(0, HEAD_CHARS)}\n[…]\n${text.slice(text.length - TAIL_CHARS)}`;
  return { text: cut, note: ` · first 2,000 and last 1,000 characters of ${text.length.toLocaleString("en-US")}` };
}

function replyLines(event: StoredEvent, time: string): string[] {
  const data = event.data as EventData["msg.assistant"];
  // The model, a tool call's name and its id come from the model's side, so a
  // line break in one could start a fake "[owner · 09:15]" at the margin.
  const lines = [`[assistant · ${oneLine(data.model)} · ${time}]`];
  const text = replyText(data.content, "\n").trim();
  if (text !== "") lines.push(indented(text));
  for (const call of replyCalls(data.content)) lines.push(`[tool call ${oneLine(call.name)} · ${oneLine(call.id)}] ${oneLine(headAndTail(JSON.stringify(call.input)).text)}`);
  return lines;
}

function resultLines(event: StoredEvent): string[] {
  const data = event.data as EventData["tool.ended"];
  const output = headAndTail(data.output);
  const lines = [`[tool result ${oneLine(data.callId)} · ${data.status}${output.note}]`];
  if (output.text !== "") lines.push(indented(output.text));
  const images = data.images?.length ?? 0;
  if (images > 0) lines.push(`[${images} image${images === 1 ? "" : "s"}]`);
  return lines;
}

// One conversation item as the observer reads it. A message another chat
// sent is labelled so, so the observer never takes it for the owner's words.
export function itemText(event: StoredEvent): string {
  const { time } = stampOf(event);
  if (event.type === "msg.assistant") return replyLines(event, time).join("\n");
  if (event.type === "tool.ended") return resultLines(event).join("\n");
  const data = event.data as EventData["msg.user"];
  const who = data.from === undefined ? "owner" : "message from another chat";
  return `[${who} · ${time}]\n${indented(data.text)}`;
}

// The items after `from` (null or not in the view: from the start) through
// `through`, in conversation order. Empty when `through` isn't in the view.
// order: the view's conversation order, when the caller already has it.
export function rangeItems(view: StoredEvent[], from: string | null, through: string, order = conversationOrder(view)): StoredEvent[] {
  const end = order.findIndex((item) => item.id === through);
  if (end === -1) return [];
  const start = order.findIndex((item) => item.id === from);
  return order.slice(start + 1, end + 1);
}

// The items, each under a "Date:" line whenever the day changes.
export function rangeTranscript(items: StoredEvent[]): string {
  const lines: string[] = [];
  let day = "";
  for (const item of items) {
    const stamp = stampOf(item);
    if (stamp.day !== day) lines.push(`Date: ${stamp.day}`);
    day = stamp.day;
    lines.push(itemText(item));
  }
  return lines.join("\n");
}

// Every request end: the parent of a reply that began a turn. Two replies in
// a row answered one request, so the second one's parent is no end.
export function requestEnds(view: StoredEvent[]): Set<string> {
  const byId = new Map(view.map((event) => [event.id, event]));
  const ends = new Set<string>();
  for (const event of view) {
    if (event.type !== "msg.assistant" || event.parent === undefined) continue;
    const startsTurn = byId.get(event.parent)?.type !== "msg.assistant";
    if (startsTurn) ends.add(event.parent);
  }
  return ends;
}

// Where to end each pass, so no pass reads more than maxChars of
// transcript: the newest request end that still fits, then on from there.
// A stretch with no request end inside it can't be split, and is one pass
// even when it is over. The last end is always `through`. Every reply that
// answered an end before `through` was sent in through's request, so the
// range's own items find its ends without walking the whole chat.
export function splitRange(view: StoredEvent[], from: string | null, through: string, maxChars: number, order = conversationOrder(view)): string[] {
  const items = rangeItems(view, from, through, order);
  const ends = requestEnds(items);
  const throughs: string[] = [];
  let pieceChars = 0;
  let pendingChars = 0;
  let lastEnd: string | undefined;
  for (const item of items) {
    pendingChars += itemText(item).length + 1;
    const isEnd = ends.has(item.id) || item.id === through;
    if (!isEnd) continue;
    const overflows = pieceChars + pendingChars > maxChars;
    if (overflows && lastEnd !== undefined) {
      throughs.push(lastEnd);
      pieceChars = 0;
    }
    pieceChars += pendingChars;
    pendingChars = 0;
    lastEnd = item.id;
  }
  if (lastEnd !== undefined) throughs.push(lastEnd);
  return throughs;
}
