// Background observer passes (docs/spec/observational-memory.md, decision 6).
// After each stored reply in a chat on observational memory, once enough of
// it is unobserved, one pass reads that stretch and appends om.observed, and
// the reflector tidies the notes if they have grown too long (reflect.ts). It
// never blocks a step: it reads only items before a stored reply's request
// end, which never change, appends only om.* events, which no request reads,
// and takes no hold. One pass per chat at a time, two across desk; the rest wait.
import { agentProfiles } from "../agents/index.ts";
import type { Bus } from "../bus.ts";
import { CHAT_SET, type ChatSet } from "../compaction/chat.ts";
import { repliesUnderWithdrawnCompactions, requestTokens } from "../compaction/cut.ts";
import { SUMMARY_HEADER, summaryText } from "../loop/compacted.ts";
import { compareEvents, threadOrder } from "../loop/order.ts";
import type { AppendInput, EventData, Llm, StoredEvent } from "../types.ts";
import type { ObserveEventData } from "./events.ts";
import { logReach, observationLog } from "./log.ts";
import { observe, observerFailing, observerRefusal } from "./observe.ts";
import { reflect } from "./reflect.ts";

export const OBSERVATIONAL = "observational";
// The page package's id, as disabledPackages names it: one switch for both halves.
export const OBSERVE_PACKAGE = "observe";

// settings.json's observational block (decision 11); a field left out takes the spec's default.
export type ObservationalSettings = {
  observeEvery?: number;
  condenseAt?: number;
  keepRaw?: number;
  reflectAt?: number;
  model?: { provider: string; model: string };
  promote?: "ask" | "never";
};

// flavour: every chat's default, settings.json's compaction.flavour.
export type BackgroundSettings = { flavour?: string; observational?: ObservationalSettings; disabledPackages?: string[] };

const OBSERVE_EVERY = 6000;
const AT_ONCE = 2;
const CHARS_PER_TOKEN = 3.5;

// The word-for-word part of a chat: everything after the active compaction's
// `through` (start), or the whole chat with none. base: the tokens every
// request sends that aren't word for word, the pinned system prompt and tools
// and the compaction's turn. passes: the usable passes inside it, oldest
// first. reachesStart: a usable pass ends at `start`. newestEnd: the
// newest request end inside it.
export type Stretch = {
  start: string | null;
  base: number;
  passes: StoredEvent[];
  reachesStart: boolean;
  newestEnd?: string;
  sizeAt(end: string | null): number | undefined;
};

// The newest compaction not undone or redacted, walking back only as far as it.
function activeIndex(ordered: StoredEvent[]): number {
  const withdrawn = new Set<string>();
  for (let i = ordered.length - 1; i >= 0; i--) {
    const event = ordered[i]!;
    if (event.type === "context.compaction_undone") withdrawn.add((event.data as EventData["context.compaction_undone"]).compaction);
    if (event.type === "event.redacted") withdrawn.add((event.data as EventData["event.redacted"]).target);
    if (event.type === "context.compacted" && !withdrawn.has(event.id)) return i;
  }
  return -1;
}

function pinnedTokens(ordered: StoredEvent[]): number {
  const created = ordered.find((event) => event.type === "thread.created");
  if (!created) return 0;
  const { system, tools } = created.data as EventData["thread.created"];
  return Math.ceil((system.length + JSON.stringify(tools ?? []).length) / CHARS_PER_TOKEN);
}

// What the compaction's turn adds to every later request: a signed block's
// size is what writing it output; desk's text is counted by its characters.
function turnTokens(compaction: StoredEvent): number {
  const data = compaction.data as EventData["context.compacted"];
  if (data.how === "anthropic") return data.usage.output;
  return Math.ceil((SUMMARY_HEADER.length + 2 + summaryText(data.content).length) / CHARS_PER_TOKEN);
}

// Sizes come from usage, so they are exact at request ends: within one chain
// of requests, the tokens between two ends are the difference of the requests
// that ended there. A reply before the active compaction sent the old chain,
// which held everything up to `start`; one after it sends the new chain, base
// and all. Walks back only to `start` (invariant 5): a bounded stretch.
// ordered: the chat's view in thread order.
export function rawStretch(ordered: StoredEvent[]): Stretch {
  const compactedAt = activeIndex(ordered);
  const compaction = compactedAt === -1 ? undefined : ordered[compactedAt]!;
  const start = compaction ? (compaction.data as EventData["context.compacted"]).through : null;
  let from = 0;
  for (let i = compactedAt - 1; i >= 0 && start !== null; i--) {
    if (ordered[i]!.id !== start) continue;
    from = i;
    break;
  }
  const stretch = ordered.slice(from);
  const pinned = pinnedTokens(ordered);
  const base = pinned + (compaction ? turnTokens(compaction) : 0);

  const typeOf = new Map(stretch.map((event) => [event.id, event.type]));
  const unsized = repliesUnderWithdrawnCompactions(stretch);
  const redacted = new Set(stretch.filter((event) => event.type === "event.redacted").map((event) => (event.data as EventData["event.redacted"]).target));
  const ends = new Map<string, StoredEvent>();
  let newestEnd: string | undefined;
  for (const event of stretch) {
    if (event.type !== "msg.assistant" || event.parent === undefined) continue;
    const startsTurn = typeOf.has(event.parent) && typeOf.get(event.parent) !== "msg.assistant";
    const isSized = requestTokens(event) > 0 && !unsized.has(event.id);
    if (!startsTurn || !isSized || ends.has(event.parent)) continue;
    ends.set(event.parent, event);
    newestEnd = event.parent;
  }
  const usable = stretch.filter((event) => event.type === "om.observed" && !redacted.has(event.id));
  const throughOf = (pass: StoredEvent) => (pass.data as ObserveEventData["om.observed"]).through;
  const passes = usable.filter((pass) => throughOf(pass) !== start && ends.has(throughOf(pass)));
  const reachesStart = usable.some((pass) => throughOf(pass) === start);

  function sizeAt(end: string | null): number | undefined {
    if (end === null || end === start) return 0;
    const reply = ends.get(end);
    if (!reply) return undefined;
    const isNewChain = compaction !== undefined && compareEvents(reply, compaction) > 0;
    if (isNewChain) return requestTokens(reply) - base;
    if (!compaction) return requestTokens(reply) - pinned;
    const atStart = ends.get(start!);
    return atStart ? requestTokens(reply) - requestTokens(atStart) : undefined;
  }

  return { start, base, passes, reachesStart, newestEnd, sizeAt };
}

// Chats nobody observes: side questions, records, agent chats and Ultracode's
// workflow agents. Background use of a ChatGPT plan is checked by observe().
function isNeverObserved(ordered: StoredEvent[]): boolean {
  const created = ordered.find((event) => event.type === "thread.created");
  const data = created?.data as EventData["thread.created"] | undefined;
  if (!data) return true;
  const isSideQuestion = data.kind === "btw";
  const isRecord = data.kind === "imported" || data.imported !== undefined;
  const isAgentChat = agentProfiles.some((profile) => profile.id === data.provider);
  const isWorkflowAgent = data.parent?.by === "workflow";
  return isSideQuestion || isRecord || isAgentChat || isWorkflowAgent;
}

// The chat's own choice, else every chat's default.
function flavourOf(ordered: StoredEvent[], fallback: string | undefined): string | undefined {
  const set = ordered.findLast((event) => event.type === CHAT_SET && (event.data as ChatSet).flavour !== undefined);
  return (set?.data as ChatSet | undefined)?.flavour ?? fallback;
}

// The stretch a pass should read now, or nothing: from the newest pass's
// `through` to the newest request end, once it holds at least observeEvery
// tokens. When the passes stop short of the active compaction's `through`
// (a summary condensed what they hadn't reached: the window's fallback, or
// a chat that was on Summary), the next pass starts where they stop, at once,
// or the next condense point would drop what only that summary held.
export function unobserved(ordered: StoredEvent[], observeEvery: number): { from: string | null; through: string } | undefined {
  const stretch = rawStretch(ordered);
  const through = stretch.newestEnd;
  if (through === undefined) return undefined;
  const newest = stretch.passes.at(-1)?.data as ObserveEventData["om.observed"] | undefined;
  const isShortOfStart = newest === undefined && !stretch.reachesStart && stretch.start !== null;
  // Rare, and over once a pass lands, so only then is the whole log folded.
  if (isShortOfStart) return { from: logReach(observationLog(ordered), ordered) ?? null, through };

  const from = newest?.through ?? stretch.start;
  if (through === from) return undefined;
  const tokens = (stretch.sizeAt(through) ?? 0) - (stretch.sizeAt(from) ?? 0);
  return tokens >= observeEvery ? { from, through } : undefined;
}

// settings: read at call time, so a change applies from the next reply.
// observeMs and retryDelaysMs: tests set them short.
export type BackgroundDeps = {
  bus: Bus;
  llm: Llm;
  append: (...inputs: AppendInput[]) => void;
  eventsOf: (thread: string) => StoredEvent[];
  settings: () => BackgroundSettings;
  observeMs?: number;
  retryDelaysMs?: number[];
};

// idle: settles once no pass runs, waits or is about to be queued, for tests.
// whileCondensing: runs a condense point's own pass once the chat's
// background call has landed, and starts no background pass for the chat
// until it ends, so a chat has one observer call at a time and no stretch
// is observed (and billed) twice.
export type Background = { idle(): Promise<void>; whileCondensing<T>(thread: string, work: () => Promise<T>): Promise<T> };

export function startBackground(deps: BackgroundDeps): Background {
  const running = new Set<string>();
  const waiting: string[] = [];
  // A reply stored while its chat's pass ran: that chat is looked at again after.
  const again = new Set<string>();
  // Each chat's background observer call in flight.
  const observing = new Map<string, Promise<unknown>>();
  const condensing = new Set<string>();
  let scheduled = 0;

  deps.bus.subscribe((frame) => {
    if (frame.type !== "event" || frame.event.type !== "msg.assistant") return;
    const { thread } = frame.event;
    // Later, so the step that stored the reply goes on first.
    scheduled++;
    setTimeout(() => {
      scheduled--;
      queue(thread);
    }, 0);
  });

  function queue(thread: string) {
    const isBusy = running.has(thread) || condensing.has(thread);
    if (isBusy) return void again.add(thread);
    if (waiting.includes(thread)) return;
    waiting.push(thread);
    next();
  }

  function next() {
    while (running.size < AT_ONCE && waiting.length > 0) {
      const thread = waiting.shift()!;
      if (condensing.has(thread)) {
        again.add(thread);
        continue;
      }
      running.add(thread);
      void passFor(thread)
        .catch((err) => console.error("desk: an observer pass failed", err))
        .finally(() => {
          running.delete(thread);
          if (again.delete(thread)) waiting.push(thread);
          next();
        });
    }
  }

  // Every check reads the chat as it is when its turn comes, not as it was queued.
  async function passFor(thread: string) {
    const settings = deps.settings();
    const isPackageOff = (settings.disabledPackages ?? []).includes(OBSERVE_PACKAGE);
    if (isPackageOff) return;
    const ordered = threadOrder(deps.eventsOf(thread));
    if (flavourOf(ordered, settings.flavour) !== OBSERVATIONAL) return;
    if (isNeverObserved(ordered)) return;
    // Three failures in a row pause passes until the next condense point.
    if (observerFailing(ordered) !== undefined) return;
    const chosen = settings.observational?.model;
    if (observerRefusal(deps.llm, ordered, chosen)) return;
    const range = unobserved(ordered, settings.observational?.observeEvery ?? OBSERVE_EVERY);
    if (!range) return;
    const observeDeps = { llm: deps.llm, append: deps.append, eventsOf: deps.eventsOf, observeMs: deps.observeMs, retryDelaysMs: deps.retryDelaysMs };
    const pass = observe(observeDeps, { thread, view: ordered, ...range, chosen });
    observing.set(thread, pass);
    const observed = await pass.finally(() => observing.delete(thread));
    if ("failed" in observed) return;
    // The observer can take a minute; if the owner turned the package off
    // meanwhile, its notes stay but no billed reflection starts.
    const isOffNow = (deps.settings().disabledPackages ?? []).includes(OBSERVE_PACKAGE);
    if (isOffNow) return;
    // A condense point observing now has the chat; the notes are tidied after a later pass.
    if (condensing.has(thread)) return;
    // In the same slot, so a chat has one call at a time, reflections included.
    await reflect(observeDeps, { thread, view: threadOrder(deps.eventsOf(thread)), reflectAt: settings.observational?.reflectAt, chosen });
  }

  async function idle() {
    while (scheduled > 0 || running.size > 0 || waiting.length > 0) await new Promise((resolve) => setTimeout(resolve, 1));
  }

  async function whileCondensing<T>(thread: string, work: () => Promise<T>): Promise<T> {
    condensing.add(thread);
    try {
      // Its failure is the background's own, already stored.
      await observing.get(thread)?.catch(() => {});
      return await work();
    } finally {
      condensing.delete(thread);
      if (again.delete(thread)) queue(thread);
    }
  }

  return { idle, whileCondensing };
}
