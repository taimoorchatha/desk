// Prepared summaries (docs/spec/compaction.md, decision 16): once a chat
// passes prepareAt of its trigger, desk writes its summary in the background
// after a reply, so at the trigger it goes in at once instead of pausing the
// chat. It listens on the bus and never blocks a step. It takes no hold: the
// builder ignores context.prepared, so nothing a request reads changes until
// beforeStep applies it as a context.compacted. Whether a prepared summary is
// still good is worked out from the events, so discarding one writes nothing.
import { agentProfiles } from "../agents/index.ts";
import type { Bus } from "../bus.ts";
import { activeCompaction } from "../loop/compacted.ts";
import { compareEvents } from "../loop/order.ts";
import { buildRequest, conversationOrder } from "../loop/request.ts";
import type { AppendInput, EventData, Llm, StoredEvent } from "../types.ts";
import type { CompactionSettings } from "./auto.ts";
import { CHAT_SET, type ChatFacts, type ChatSet } from "./chat.ts";
import { tokensAfter, wholeCut } from "./cut.ts";
import { type Flavour, type Written, summaryFlavour } from "./flavours.ts";

// The default of decision 13: prepare from 70% of the trigger.
const PREPARE_AT = 0.7;
// Room for the summary, as run.ts gives it.
const SUMMARY_MAX_TOKENS = 16_000;

// Where a chat stands against its trigger, as auto.ts works it out before a
// step. Absent when automatic compaction doesn't run for the chat.
export type Standing = { settings: CompactionSettings; chat: ChatFacts; trigger: number; estimate: number; flavour: Flavour };

export type PrepareDeps = {
  llm: Llm;
  bus: Bus;
  append: (...inputs: AppendInput[]) => void;
  eventsOf: (thread: string) => StoredEvent[];
  standing: (thread: string) => Promise<Standing | undefined>;
};

// A prepared summary no longer fits the chat once any of these is stored
// after it: a rewind changed files under it, a redaction may be quoted in it,
// a signed block belongs to the model it was written for, and a compaction or
// an Undo moved the cut. A branch never sees its parent's, since
// context.prepared isn't inherited (src/branches/view.ts).
const DISCARDING = new Set(["checkpoint.restored", "event.redacted", "thread.model_changed", "context.compacted", "context.compaction_undone"]);

function discards(event: StoredEvent): boolean {
  if (DISCARDING.has(event.type)) return true;
  if (event.type !== CHAT_SET) return false;
  const set = event.data as ChatSet;
  return set.flavour !== undefined || set.auto === false;
}

// The newest context.prepared and the newest event that discards one, by
// thread order. Folded once per view array, as chat.ts folds its facts, so
// the check before each step reads only what was added since the last.
type Fold = { seen: number; prepared?: StoredEvent; discard?: StoredEvent };
const folds = new WeakMap<StoredEvent[], Fold>();

const isNewer = (event: StoredEvent, than: StoredEvent | undefined) => than === undefined || compareEvents(event, than) > 0;

function foldOf(view: StoredEvent[]): Fold {
  const fold = folds.get(view) ?? { seen: 0 };
  folds.set(view, fold);
  for (let index = fold.seen; index < view.length; index++) {
    const event = view[index]!;
    if (event.type === "context.prepared" && isNewer(event, fold.prepared)) fold.prepared = event;
    if (discards(event) && isNewer(event, fold.discard)) fold.discard = event;
  }
  fold.seen = view.length;
  return fold;
}

// The newest prepared summary that nothing has discarded since, written by
// the flavour the chat uses now.
function livePrepared(view: StoredEvent[], flavour: Flavour): StoredEvent | undefined {
  const { prepared, discard } = foldOf(view);
  if (!prepared) return undefined;
  if (discard && compareEvents(discard, prepared) > 0) return undefined;
  const writtenBy = (prepared.data as EventData["context.prepared"]).flavour ?? summaryFlavour.id;
  if (writtenBy !== flavour.id) return undefined;
  return prepared;
}

function markOf(standing: Standing): number {
  return Math.floor((standing.settings.prepareAt ?? PREPARE_AT) * standing.trigger);
}

// The builder starts only from a compaction whose `through` is still a
// conversation item, and a summary must cover more than the one in force.
// It reads the whole chat, but only at the trigger, where a fresh compaction
// would read it too.
function cutStillFits(ordered: StoredEvent[], through: string): boolean {
  const order = conversationOrder(ordered);
  const at = order.findIndex((item) => item.id === through);
  if (at === -1) return false;
  const active = activeCompaction(ordered, order);
  const activeThrough = (active?.data as EventData["context.compacted"] | undefined)?.through;
  return at > order.findIndex((item) => item.id === activeThrough);
}

// An agent keeps and compacts its own history.
function isAgentChat(view: StoredEvent[]): boolean {
  const created = view.find((event) => event.type === "thread.created");
  const provider = (created?.data as EventData["thread.created"] | undefined)?.provider;
  return agentProfiles.some((profile) => profile.id === provider);
}

function untilSettled(done: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void done.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

const noop = () => {};

function preparedEvent(thread: string, through: string, flavour: Flavour, written: Written, tokens: { before: number; after: number }): AppendInput {
  const data: EventData["context.prepared"] = {
    through,
    how: written.how,
    model: written.model,
    ...(written.provider === undefined ? {} : { provider: written.provider }),
    content: written.content,
    stopReason: written.stopReason,
    usage: written.usage,
    ...(flavour.id === summaryFlavour.id ? {} : { flavour: flavour.id }),
    tokens,
  };
  return { thread, type: "context.prepared", data };
}

export function createPrepared(deps: PrepareDeps) {
  // One summary in flight per chat. Its controller stops it when the chat
  // changes under it; a stopped one writes nothing, as Stop never does. A
  // fresh compaction at the trigger has none: the reply's own signal stops it.
  const inFlight = new Map<string, { controller?: AbortController; done: Promise<void> }>();
  // Chats whose summary failed in a way that was billed: not tried again
  // until the chat compacts, or a model that can't summarise it bills each reply.
  const gaveUp = new Set<string>();

  deps.bus.subscribe((frame) => {
    if (frame.type !== "event") return;
    const { event } = frame;
    if (discards(event)) inFlight.get(event.thread)?.controller?.abort();
    // A branch's view takes in its parent's later redactions, but the event
    // names the parent, so a branch's summary would quote the redacted text.
    // Redactions are rare: every summary in flight is stopped.
    if (event.type === "event.redacted") for (const writing of inFlight.values()) writing.controller?.abort();
    if (event.type === "context.compacted") gaveUp.delete(event.thread);
    // Later, so the step that stored the reply goes on first.
    if (event.type === "msg.assistant") setTimeout(() => void consider(event.thread), 0);
  });

  // The five checks of decision 16: auto on for the chat (standing), past the
  // mark, none live or in flight, not a side question, record or agent chat
  // (standing and the cut), and background use allowed on a ChatGPT plan.
  async function consider(thread: string) {
    try {
      if (inFlight.has(thread) || gaveUp.has(thread)) return;
      const standing = await deps.standing(thread);
      if (!standing || standing.flavour.ownsBackground) return;
      if (standing.estimate < markOf(standing)) return;
      if (livePrepared(deps.eventsOf(thread), standing.flavour)) return;
      // The cause only words the refusal; any refusal means background use is off.
      if (deps.llm.backgroundRefusal?.(standing.chat.provider, "peer")) return;
      if (inFlight.has(thread)) return;
      const controller = new AbortController();
      const done = prepare(thread, standing, controller.signal)
        .catch((err) => {
          if (!controller.signal.aborted) console.error("desk: could not prepare a summary", err);
        })
        .finally(() => inFlight.delete(thread));
      inFlight.set(thread, { controller, done });
    } catch (err) {
      console.error("desk: could not check whether to prepare a summary", err);
    }
  }

  // Decision 3's cut as of now: the request the newest reply answered.
  async function prepare(thread: string, standing: Standing, signal: AbortSignal) {
    const view = deps.eventsOf(thread);
    if (isAgentChat(view)) return;
    const cut = wholeCut(view);
    if ("refused" in cut) return;
    const request = buildRequest(view, { maxTokens: SUMMARY_MAX_TOKENS, endAt: cut.through });
    const run = { thread, view, through: cut.through, request, keep: standing.settings.instructions, llm: deps.llm, signal };
    const written = await standing.flavour.write(run);
    if (signal.aborted) return;
    if (!("failed" in written)) {
      const tokens = { before: cut.before, after: tokensAfter(cut, written.usage.output) };
      deps.append(preparedEvent(thread, cut.through, standing.flavour, written, tokens));
      return;
    }
    gaveUp.add(thread);
    // Stored only when billed, so the call counts toward Activity and YOLO's cap.
    if (!written.usage) return;
    const provider = request.provider === undefined ? {} : { provider: request.provider };
    const data: EventData["context.compaction_failed"] = { by: "auto", model: request.model, ...provider, reason: written.failed, usage: written.usage };
    deps.append({ thread, type: "context.compaction_failed", data });
  }

  // At the trigger: waits for a summary still being written, then appends the
  // live one as the chat's compaction, with no model call. False when there
  // is none, or it no longer brings the chat under the mark, and the caller
  // compacts fresh. before: the chat's estimate. Throws only on abort, with
  // nothing written.
  async function apply(thread: string, executionId: string, before: number, signal: AbortSignal): Promise<boolean> {
    // Waiting for the summary already being written costs less than paying
    // for a second one, and shows the row a fresh compaction would.
    const writing = inFlight.get(thread);
    if (writing) {
      const live = { type: "compaction.live", thread, before } as const;
      deps.bus.publish({ ...live, state: "running" });
      try {
        await untilSettled(writing.done, signal);
      } finally {
        deps.bus.publish({ ...live, state: "ended" });
      }
    }
    const standing = await deps.standing(thread);
    if (!standing) return false;
    const prepared = livePrepared(deps.eventsOf(thread), standing.flavour);
    if (!prepared) return false;
    const data = prepared.data as EventData["context.prepared"];
    // Everything after `through` stays word for word, however much came since,
    // so applying it frees what it freed when it was written.
    const after = standing.estimate - (data.tokens.before - data.tokens.after);
    if (after >= markOf(standing)) return false;
    if (!cutStillFits(standing.chat.ordered, data.through)) return false;

    // Its fields as written, except the estimates, which are the chat's now.
    const compacted: EventData["context.compacted"] = {
      ...data,
      by: "auto",
      executionId,
      tokens: { before: standing.estimate, after: Math.max(0, after) },
      prepared: prepared.id,
    };
    deps.append({ thread, type: "context.compacted", data: compacted });
    return true;
  }

  // A fresh compaction at the trigger takes the chat's slot too. A step whose
  // tools finish without I/O reaches the trigger before the listener's
  // setTimeout, and the listener would then pay for a second summary.
  function holdWhile(thread: string, compacting: Promise<unknown>) {
    const done = compacting.then(noop, noop).finally(() => inFlight.delete(thread));
    inFlight.set(thread, { done });
  }

  return { apply, holdWhile };
}
