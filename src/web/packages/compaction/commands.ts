// /compact [N%] [focus] (docs/spec/compaction.md, decision 15), typed in the
// composer, run from the palette, or from the meter's menu. The hint line and
// the live row plan the cut with desk's own src/compaction/cut.ts, from
// events the page already holds, so they say what desk will do.
import { percentCut, wholeCut } from "../../../compaction/cut.ts";
import { activeCompaction } from "../../../loop/compacted.ts";
import { threadOrder } from "../../../loop/order.ts";
import { conversationOrder, threadProvider, threadSettings } from "../../../loop/request.ts";
import { costOf, isLongPrompt, priceOf } from "../../../llm/prices.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { deskFetch, postJson } from "../../api.ts";
import type { Command } from "../../slots.tsx";
import type { Store } from "../../store.ts";
import { formatTokens } from "../yolo/info.ts";

const RANGE = "Pick a share from 10% to 90%, or /compact alone to condense everything but the last reply.";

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

// condenses: the conversation tokens the summary replaces, of condensable,
// the chat less its pinned part. turns: the owner's messages condensed.
// share: the percent it condenses, set only when even the oldest cut is
// over N. inputTokens: the request the summary rebuilds.
export type Plan = { through: string; condenses: number; condensable: number; turns: number; share?: number; inputTokens: number };

// desk's cut, in the words the hint and the live row need, or why there is none.
export function planCompact(view: StoredEvent[], percent?: number): Plan | { refused: string } {
  const cut = percent === undefined ? wholeCut(view) : percentCut(view, percent);
  if ("refused" in cut) return cut;
  const events = threadOrder(view);
  const order = conversationOrder(events);
  const activeThrough = (activeCompaction(events, order)?.data as EventData["context.compacted"] | undefined)?.through;
  const from = order.findIndex((item) => item.id === activeThrough);
  const to = order.findIndex((item) => item.id === cut.through);
  const turns = order.filter((item, index) => item.type === "msg.user" && index > from && index <= to).length;
  const plan: Plan = { through: cut.through, condenses: Math.max(0, cut.summarised - cut.pinned), condensable: Math.max(1, cut.before - cut.pinned), turns, inputTokens: cut.summarised };
  if (cut.share !== undefined) plan.share = cut.share;
  return plan;
}

// At the full input price: an older request may have left the prompt cache.
export function costText(events: StoredEvent[], inputTokens: number): string {
  const price = priceOf(threadProvider(events), threadSettings(events).model);
  if (!price) return "";
  const usage = { input: inputTokens, output: 0, cacheRead: 0, cacheWrite: 0 };
  const dollars = costOf(price, usage, isLongPrompt(price, usage));
  return dollars < 0.01 ? " · under $0.01" : ` · ≈ $${dollars.toFixed(2)}`;
}

// Each view's hints by share, so a keystroke in the focus, which changes
// nothing the hint says, only looks one up: planning reads the whole chat.
// The length is kept too, since the store extends a list in place while it
// replays.
const hintsOf = new WeakMap<StoredEvent[], { length: number; hints: Map<string, string> }>();

// The muted line under the composer while /compact is typed. No request is made.
export function compactHint(view: StoredEvent[], args: string): string {
  const parsed = parseCompact(args);
  const key = "problem" in parsed ? parsed.problem : String(parsed.percent ?? "");
  let cached = hintsOf.get(view);
  if (cached?.length !== view.length) {
    cached = { length: view.length, hints: new Map() };
    hintsOf.set(view, cached);
  }
  let hint = cached.hints.get(key);
  if (hint === undefined) {
    hint = hintFor(view, parsed);
    cached.hints.set(key, hint);
  }
  return hint;
}

function hintFor(view: StoredEvent[], parsed: CompactArgs | { problem: string }): string {
  if (!view.some((event) => event.type === "thread.created")) return "";
  if ("problem" in parsed) return parsed.problem;
  const plan = planCompact(view, parsed.percent);
  if ("refused" in plan) return plan.refused;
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
  const plan = args.percent === undefined ? undefined : planCompact(store.viewOf(thread), args.percent);
  const share = plan && !("refused" in plan) ? plan.share : undefined;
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
