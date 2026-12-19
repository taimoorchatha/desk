// /compact [N%] [focus] (docs/spec/compaction.md, decision 15), typed in the
// composer, run from the palette, or from the meter's menu. The page works out
// what a cut would condense from events it already holds, for the hint line
// and the live row; the server's src/compaction/cut.ts makes the real cut, and
// can't be imported here because it reads the agent list from desk's files.
import { activeCompaction } from "../../../loop/compacted.ts";
import { isBefore, threadOrder } from "../../../loop/order.ts";
import { conversationOrder, threadProvider, threadSettings } from "../../../loop/request.ts";
import { costOf, isLongPrompt, priceOf } from "../../../llm/prices.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { deskFetch, postJson } from "../../api.ts";
import type { Command } from "../../slots.tsx";
import type { Store } from "../../store.ts";
import { formatTokens } from "../yolo/info.ts";

// As cut.ts counts text no reply has sized yet.
const CHARS_PER_TOKEN = 3.5;
const RANGE = "Pick a share from 10% to 90%, or /compact alone to condense everything but the last reply.";
const NOTHING_YET = "Nothing to compact yet.";
const NOTHING_NEW = "Nothing new since the last compaction.";

// Thrown so the composer keeps what was typed, and shows these words alone.
class Problem extends Error {
  override toString() {
    return this.message;
  }
}

export type CompactArgs = { percent?: number; focus: string };

// N% leads, a whole number from 10 to 90, maybe in brackets, ended by a
// space or one of , . : ; before the focus. A bare number is refused, so a
// focus that starts with a number is never read as a share. So is anything
// else that starts like a share: read as a focus, it would condense
// everything but the last reply, many times what was asked.
const SHARE_FIRST = /^(?:\((\d+(?:\.\d+)?)%\)|(\d+(?:\.\d+)?)%)(?=[,.:;\s]|$)[,.:;]?/;
const LOOKS_LIKE_SHARE = /^\(?[\d.]+%/;

export function parseCompact(args: string): CompactArgs | { problem: string } {
  const text = args.trim();
  const share = SHARE_FIRST.exec(text);
  if (!share) {
    const first = text.split(/\s/, 1)[0]!;
    if (/^\d+$/.test(first)) return { problem: `Add % to condense a share: /compact ${first}%.` };
    if (LOOKS_LIKE_SHARE.test(text)) return { problem: RANGE };
    return { focus: text };
  }
  const percent = Number(share[1] ?? share[2]);
  const isWhole = Number.isInteger(percent);
  const inRange = percent >= 10 && percent <= 90;
  if (!isWhole || !inRange) return { problem: RANGE };
  return { percent, focus: text.slice(share[0].length).trim() };
}

function requestTokens(reply: StoredEvent): number {
  const { usage } = reply.data as EventData["msg.assistant"];
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

function charsOf(event: StoredEvent): number {
  if (event.type === "msg.user") return (event.data as EventData["msg.user"]).text.length;
  if (event.type === "msg.system") return (event.data as EventData["msg.system"]).text.length;
  if (event.type === "tool.ended") return (event.data as EventData["tool.ended"]).output.length;
  return 0;
}

// The system prompt and tools, which every request holds and no cut condenses.
export function pinnedTokens(events: StoredEvent[]): number {
  const created = events.find((event) => event.type === "thread.created");
  if (!created) return 0;
  const { system, tools } = created.data as EventData["thread.created"];
  return Math.ceil((system.length + JSON.stringify(tools ?? []).length) / CHARS_PER_TOKEN);
}

// The chat's size now: the newest reply's request and output, then what was
// stored since, by its characters. events: in thread order.
export function estimateTokens(events: StoredEvent[]): number {
  let chars = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === "msg.assistant") return requestTokens(event) + (event.data as EventData["msg.assistant"]).usage.output + Math.ceil(chars / CHARS_PER_TOKEN);
    chars += charsOf(event);
  }
  return pinnedTokens(events) + Math.ceil(chars / CHARS_PER_TOKEN);
}

// condenses: the conversation tokens the summary replaces, of condensable,
// the chat less its pinned part. turns: the messages condensed. share: the
// percent it condenses, set only when even the oldest cut is over N.
export type Plan = { through: string; condenses: number; condensable: number; turns: number; share?: number; inputTokens: number };

// Where the cut falls, as cut.ts chooses it: the end of a request sent since
// the active compaction, never inside a turn; the newest one for the whole
// cut, the newest that condenses at most N% for /compact N%.
export function planCompact(view: StoredEvent[], percent?: number): Plan | undefined {
  const events = threadOrder(view);
  const order = conversationOrder(events);
  const position = new Map(order.map((item, index) => [item.id, index]));
  const active = activeCompaction(events, order);
  const activeThrough = (active?.data as EventData["context.compacted"] | undefined)?.through ?? "";
  const lastSummarised = position.get(activeThrough) ?? -1;
  const ends = order.filter((item) => {
    if (item.type !== "msg.assistant") return false;
    const parent = position.get(item.parent ?? "");
    if (parent === undefined) return false;
    const splitsATurn = order[parent]!.type === "msg.assistant";
    const isSince = parent > lastSummarised && (!active || isBefore(active, item));
    return isSince && !splitsATurn && requestTokens(item) > 0;
  });
  if (ends.length === 0) return undefined;

  const pinned = pinnedTokens(events);
  const condensable = Math.max(1, estimateTokens(events) - pinned);
  const condenses = (reply: StoredEvent) => Math.max(0, requestTokens(reply) - pinned);
  const fitting = percent === undefined ? ends.at(-1) : ends.findLast((reply) => condenses(reply) * 100 <= percent * condensable);
  const picked = fitting ?? ends[0]!;
  const through = picked.parent!;
  const cutAt = position.get(through)!;
  const turns = order.filter((item, index) => item.type === "msg.user" && index > lastSummarised && index <= cutAt).length;
  const plan: Plan = { through, condenses: condenses(picked), condensable, turns, inputTokens: requestTokens(picked) };
  if (!fitting) plan.share = Math.round((condenses(picked) * 100) / condensable);
  return plan;
}

// At the full input price: an older request may have left the prompt cache.
function costText(events: StoredEvent[], inputTokens: number): string {
  const price = priceOf(threadProvider(events), threadSettings(events).model);
  if (!price) return "";
  const usage = { input: inputTokens, output: 0, cacheRead: 0, cacheWrite: 0 };
  const dollars = costOf(price, usage, isLongPrompt(price, usage));
  return dollars < 0.01 ? " · under $0.01" : ` · ≈ $${dollars.toFixed(2)}`;
}

// The muted line under the composer while /compact is typed. No request is made.
export function compactHint(view: StoredEvent[], args: string): string {
  if (!view.some((event) => event.type === "thread.created")) return "";
  const parsed = parseCompact(args);
  if ("problem" in parsed) return parsed.problem;
  const plan = planCompact(view, parsed.percent);
  if (!plan) return view.some((event) => event.type === "context.compacted") ? NOTHING_NEW : NOTHING_YET;
  const condenses = `Condenses ≈${formatTokens(plan.condenses)} of ${formatTokens(plan.condensable)} tokens`;
  const keeps = formatTokens(Math.max(0, plan.condensable - plan.condenses));
  const cost = costText(view, plan.inputTokens);
  if (parsed.percent === undefined) return `${condenses} and keeps the last reply word for word${cost}`;
  let which = plan.turns === 1 ? "the first turn" : `the first ${plan.turns} turns`;
  if (plan.share !== undefined) which = `${plan.share}%: the first turn alone is that long`;
  return `${condenses} (${which}) and keeps ≈${keeps} word for word${cost}`;
}

// The share each running /compact N% condenses past what was asked, by
// thread, for the live row. Only this page knows it until the answer comes.
const overShares = new Map<string, number>();

export function overShareOf(thread: string): number | undefined {
  return overShares.get(thread);
}

type Answer = { outcome: "compacted" | "failed" | "stopped"; share?: number };

// One clientId per thread and typed share and focus, kept for the tab as the
// composer keeps a message's, until desk has taken the compaction or
// answered. Pressing /compact again after a lost answer, or after a reload,
// then gets desk's first answer rather than compacting twice.
// Tests render without a browser, where there is no sessionStorage.
function clientIdFor(thread: string, asked: string): string {
  if (typeof sessionStorage === "undefined") return crypto.randomUUID();
  const earlier = JSON.parse(sessionStorage.getItem(`desk.compact.${thread}`) ?? "null");
  if (earlier?.asked === asked) return earlier.clientId;
  const clientId = crypto.randomUUID();
  sessionStorage.setItem(`desk.compact.${thread}`, JSON.stringify({ asked, clientId }));
  return clientId;
}

function forgetClientId(thread: string) {
  if (typeof sessionStorage === "undefined") return;
  sessionStorage.removeItem(`desk.compact.${thread}`);
}

// Answers once desk has taken the compaction: its live frames say it is
// running, or desk answered first (a refusal throws with desk's words). It
// doesn't wait for the summary, which can take minutes: the composer stays
// free, and a message sent meanwhile waits on desk's hold (decision 5). The
// live row, the divider or the failed row say the rest.
export async function startCompact(store: Store, thread: string, args: CompactArgs): Promise<string | undefined> {
  const share = args.percent === undefined ? undefined : planCompact(store.viewOf(thread), args.percent)?.share;
  const focus = args.focus.trim();
  const asked = { ...(focus ? { instructions: focus } : {}), ...(args.percent === undefined ? {} : { percent: args.percent }) };
  const body = { ...asked, clientId: clientIdFor(thread, JSON.stringify(asked)) };
  // A compaction already running isn't this one: desk refuses this one at once.
  const wasRunning = store.get().compacting.has(thread);
  const started = Promise.withResolvers<"started">();
  const unsubscribe = store.subscribe(`compacting:${thread}`, () => {
    if (!wasRunning && store.get().compacting.has(thread)) started.resolve("started");
  });
  if (share !== undefined) overShares.set(thread, share);
  const answered: Promise<Answer> = postJson(`/api/threads/${thread}/compact`, body).finally(() => {
    overShares.delete(thread);
    unsubscribe();
  });
  // A refusal or a lost answer keeps the clientId: desk keeps no answer for
  // a refused one, so the next press starts afresh. Once desk has taken it,
  // the timeline shows how it ended, a lost answer included.
  answered.then(() => forgetClientId(thread), () => {});
  const first = await Promise.race([answered, started.promise]);
  if (first === "started") {
    forgetClientId(thread);
    return undefined;
  }
  if (first.outcome === "stopped") return "Stopped. Nothing was compacted.";
  if (first.outcome === "compacted" && first.share !== undefined) return `Condensed the oldest ${first.share}%: the first turn alone was that long.`;
  return undefined;
}

// Stop on the live row: answers once the compaction has let go of the chat.
export async function stopCompact(thread: string): Promise<void> {
  // The guard refuses any request but a GET that isn't JSON, a body or not.
  const init = { method: "DELETE", headers: { "content-type": "application/json" } };
  const res = await deskFetch(`/api/threads/${thread}/compact`, init).catch(() => null);
  if (res === null) throw new Problem("Can't reach desk. Is it running?");
  if (!res.ok) throw new Problem((await res.text()) || "desk refused that without saying why.");
}

export const compactCommand: Command = {
  id: "compaction.compact",
  title: "Condense the older part of this chat into a summary",
  slash: "compact",
  ask: "How much, and what to keep? Leave it blank for everything but the last reply, or type 40% keep file paths.",
  hint: ({ store, thread }, args) => (thread ? compactHint(store.viewOf(thread), args) : ""),
  run: async ({ store, thread }, args) => {
    if (!thread) return "Open a chat first.";
    const parsed = parseCompact(args);
    if ("problem" in parsed) throw new Problem(parsed.problem);
    return startCompact(store, thread, parsed);
  },
};
