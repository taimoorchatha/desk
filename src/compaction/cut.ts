// Where a compaction cuts, and the token estimates around it
// (docs/spec/compaction.md, decisions 3, 7 and 15). The rule: summarise exactly
// the messages of a request the chat already sent, and keep that request's
// reply and everything after it word for word. That request fit the window
// once, so it fits again, and its prefix may still be in the prompt cache.
// Pure: it reads only the chat's events, so the page plans its hint and
// live row with this same code, and never drifts from desk's cut.
import { activeCompaction } from "../loop/compacted.ts";
import { isBefore, threadOrder } from "../loop/order.ts";
import { conversationOrder } from "../loop/request.ts";
import type { EventData, StoredEvent } from "../types.ts";

// For text no reply has counted yet. Rough on purpose: the 20% headroom
// below the window covers it (decision 6).
const CHARS_PER_TOKEN = 3.5;

export const NOTHING_YET = "Nothing to compact yet.";
export const NOTHING_NEW = "Nothing new since the last compaction.";
export const NOT_COMPACTED = "Side questions, imported records and agent chats aren't compacted.";

// through: the last item summarised, the end of a request already sent.
// before: the chat's estimated size now. summarised: that request's size,
// which the summary replaces. pinned: the system prompt and tools, which are
// never summarised. percent: the N of /compact N%. share: the percent it
// condenses, set only when even the oldest request end was over N.
export type Cut = { through: string; before: number; summarised: number; pinned: number; percent?: number; share?: number };
export type CutResult = Cut | { refused: string };

// Side questions stay small, and a record is never sent to a model. Agent
// chats are refused by run.ts, since the agent list is read from desk's files.
function refusal(events: StoredEvent[]): string | undefined {
  const created = events.find((event) => event.type === "thread.created");
  const data = created?.data as EventData["thread.created"] | undefined;
  if (!data) return NOTHING_YET;
  const isSideQuestion = data.kind === "btw";
  const isRecord = data.kind === "imported" || data.imported !== undefined;
  if (isSideQuestion || isRecord) return NOT_COMPACTED;
  return undefined;
}

// What the request a reply answered cost: all of it was input.
export function requestTokens(reply: StoredEvent): number {
  const { usage } = reply.data as EventData["msg.assistant"];
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

function charsOf(event: StoredEvent): number {
  if (event.type === "msg.user") return (event.data as EventData["msg.user"]).text.length;
  if (event.type === "msg.system") return (event.data as EventData["msg.system"]).text.length;
  if (event.type === "tool.ended") return (event.data as EventData["tool.ended"]).output.length;
  return 0;
}

function pinnedChars(events: StoredEvent[]): number {
  const created = events.find((event) => event.type === "thread.created");
  if (!created) return 0;
  const { system, tools } = created.data as EventData["thread.created"];
  return system.length + JSON.stringify(tools ?? []).length;
}

// Replies stored while a compaction was in force that was later undone or
// redacted: their usage sized a request under its summary, but the builder
// now rebuilds the whole history there, so they size no cut or estimate.
// The same rule as request.ts's for their thinking. events: in thread order.
export function repliesUnderWithdrawnCompactions(events: StoredEvent[]): Set<string> {
  const withdrawals = new Map<string, StoredEvent>();
  for (const event of events) {
    let target: string | undefined;
    if (event.type === "context.compaction_undone") target = (event.data as EventData["context.compaction_undone"]).compaction;
    if (event.type === "event.redacted") target = (event.data as EventData["event.redacted"]).target;
    if (target !== undefined && !withdrawals.has(target)) withdrawals.set(target, event);
  }
  const unsized = new Set<string>();
  for (const compaction of events) {
    const withdrawal = withdrawals.get(compaction.id);
    if (compaction.type !== "context.compacted" || !withdrawal) continue;
    for (const reply of events) {
      const wasWrittenUnderIt = reply.type === "msg.assistant" && isBefore(compaction, reply) && isBefore(reply, withdrawal);
      if (wasWrittenUnderIt) unsized.add(reply.id);
    }
  }
  return unsized;
}

// The chat's size now: the newest reply's request plus what it added, then
// what was stored since, by its characters. It walks back only as far as
// that reply, so its cost grows with what came since, not with history.
// The pinned system prompt and tools are in every reply's request, so they
// count only when no reply has: a branch's own thread.created comes after
// the replies it inherits. An unsized reply is walked past, counting what
// it added. events: in thread order.
export function estimateTokens(events: StoredEvent[], unsized = new Set<string>()): number {
  let chars = 0;
  let added = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === "msg.assistant") {
      const { output } = (event.data as EventData["msg.assistant"]).usage;
      added += output;
      if (unsized.has(event.id)) continue;
      return requestTokens(event) + added + Math.ceil(chars / CHARS_PER_TOKEN);
    }
    chars += charsOf(event);
  }
  return added + Math.ceil((chars + pinnedChars(events)) / CHARS_PER_TOKEN);
}

function pinnedTokens(events: StoredEvent[]): number {
  return Math.ceil(pinnedChars(events) / CHARS_PER_TOKEN);
}

// The reply whose request a cut ends: two replies in a row share an
// assistant turn, so a reply whose parent is a reply answered the same
// request, and the cut walks back to the first of them.
function firstOfTurn(reply: StoredEvent, byId: Map<string, StoredEvent>): StoredEvent {
  let first = reply;
  let parent = byId.get(first.parent ?? "");
  while (parent?.type === "msg.assistant") {
    first = parent;
    parent = byId.get(first.parent ?? "");
  }
  return first;
}

// A cut at the end of the request `reply` answered, refused when that is
// at or before the active compaction's own cut.
// events: in thread order.
export function cutAt(events: StoredEvent[], reply: StoredEvent, unsized: Set<string>): CutResult {
  const byId = new Map(events.map((event) => [event.id, event]));
  const answered = firstOfTurn(reply, byId);
  const order = conversationOrder(events);
  const at = order.findIndex((item) => item.id === answered.parent);
  if (at === -1) return { refused: NOTHING_YET };

  const active = activeCompaction(events, order);
  const activeThrough = (active?.data as EventData["context.compacted"] | undefined)?.through;
  const lastSummarised = order.findIndex((item) => item.id === activeThrough);
  if (at <= lastSummarised) return { refused: NOTHING_NEW };

  return { through: answered.parent!, before: estimateTokens(events, unsized), summarised: requestTokens(answered), pinned: pinnedTokens(events) };
}

// Decision 3's cut: everything up to the newest request the chat sent that
// the builder still rebuilds.
export function wholeCut(view: StoredEvent[]): CutResult {
  const events = threadOrder(view);
  const refused = refusal(events);
  if (refused) return { refused };
  const unsized = repliesUnderWithdrawnCompactions(events);
  const newest = events.findLast((event) => event.type === "msg.assistant" && !unsized.has(event.id));
  if (!newest) return { refused: NOTHING_YET };
  return cutAt(events, newest, unsized);
}

// The chat's size once the summary stands in for the request it summarised:
// the pinned part is counted again, since that request held it too.
export function tokensAfter(cut: Cut, summaryOutput: number): number {
  return Math.max(0, cut.before - cut.summarised + summaryOutput + cut.pinned);
}

// Where /compact N% may cut: the end of each request sent since the active
// compaction, which its reply's usage sizes exactly. A reply whose parent is
// a reply shares its turn, so it would split one; a reply with no usage, or
// an unsized one, has no size. events: in thread order.
export function candidates(events: StoredEvent[], unsized = repliesUnderWithdrawnCompactions(events)): StoredEvent[] {
  const order = conversationOrder(events);
  const position = new Map(order.map((item, index) => [item.id, index]));
  const active = activeCompaction(events, order);
  const activeThrough = (active?.data as EventData["context.compacted"] | undefined)?.through ?? "";
  const lastSummarised = position.get(activeThrough) ?? -1;

  return events.filter((event) => {
    if (event.type !== "msg.assistant") return false;
    const parent = position.get(event.parent ?? "");
    if (parent === undefined) return false;
    const splitsATurn = order[parent]!.type === "msg.assistant";
    const isSince = parent > lastSummarised && (!active || isBefore(active, event));
    const hasSize = requestTokens(event) > 0 && !unsized.has(event.id);
    return isSince && hasSize && !splitsATurn;
  });
}

// Decision 15's cut: the newest request end that condenses at most `percent`
// of the chat less its pinned part, rounding down so it never condenses more
// than asked. When even the oldest condenses more (one very long first
// turn), the oldest, with its share. With no earlier request end since the
// last compaction, it is the whole cut.
export function percentCut(view: StoredEvent[], percent: number): CutResult {
  const whole = wholeCut(view);
  if ("refused" in whole) return whole;
  const events = threadOrder(view);
  const unsized = repliesUnderWithdrawnCompactions(events);
  const options = candidates(events, unsized);
  if (options.length === 0) return { ...whole, percent };

  const condensable = Math.max(1, whole.before - whole.pinned);
  const condenses = (reply: StoredEvent) => requestTokens(reply) - whole.pinned;
  const fitting = options.findLast((reply) => condenses(reply) * 100 <= percent * condensable);
  const picked = fitting ?? options[0]!;
  const cut = cutAt(events, picked, unsized);
  if ("refused" in cut) return cut;
  if (fitting) return { ...cut, percent };
  return { ...cut, percent, share: Math.round((condenses(picked) * 100) / condensable) };
}

// A flavour's proposed cut (decision 18), taken only when it ends one of the
// requests /compact N% could cut at; anything else gets decision 3's cut.
export function proposedCut(view: StoredEvent[], through: string): CutResult {
  const whole = wholeCut(view);
  if ("refused" in whole) return whole;
  const events = threadOrder(view);
  const unsized = repliesUnderWithdrawnCompactions(events);
  const proposed = candidates(events, unsized).find((reply) => reply.parent === through);
  if (!proposed) return whole;
  return cutAt(events, proposed, unsized);
}
