// Runs one model reply at a time per thread and is the only place that knows
// whether a thread is running. A reply is an execution of steps: each step asks
// the model, stores its answer with the tool calls it made, then runs them.
// Everything it writes goes through the event log and is published on the bus;
// streamed text lives here only while it runs.
import type { Database } from "bun:sqlite";
import { type AgentBackends, createAgentTurns } from "../agents/turn.ts";
import { refuseCalls } from "../branches/btw.ts";
import { createChildren } from "../children/report.ts";
import type { Bus } from "../bus.ts";
import { nextRelease } from "../peers/release.ts";
import { createClaims } from "../peers/claims.ts";
import { createPeerSeam } from "../peers/seam.ts";
import { replyCalls } from "../llm/content.ts";
import { ANTHROPIC } from "../llm/providers.ts";
import { join } from "node:path";
import { config } from "../config.ts";
import { type Limits, loadLimits } from "../permissions/limits.ts";
import { envFilesReadable, type PeerMode, type YoloSetting } from "../permissions/rules.ts";
import { snapshot, unrecordedPaths } from "../checkpoints/git.ts";
import { appendEvent, chatImages, threadMode } from "../store/events.ts";
import { builtinTools } from "../tools/registry.ts";
import { acceptShownChanges } from "../tools/write-file.ts";
import type { AppendInput, EventData, Llm, PeerStart, PermissionRule, ServerFrame, StoredEvent, ToolCtx, ToolDef } from "../types.ts";
import { createWorkspaceContexts } from "../workspace/context.ts";
import { type YoloEnd, yoloEndAfterStep } from "../yolo/cap.ts";
import { createAsks } from "./asks.ts";
import { batches, createCalls, describe } from "./calls.ts";
import { buildRequest, conversationOrder } from "./request.ts";
import { resumeAfterRestart } from "./resume.ts";
import { DrainedError, isAbortError, type StreamDeps, streamWithRetries } from "./stream.ts";
import { createThreadCache } from "./thread-cache.ts";
import { endsWithMessageSince, needsReply } from "./unanswered.ts";

// tools defaults to builtinTools; stopGraceMs to 3 s and retryDelaysMs to
// 1, 4 and 15 s (tests shorten them). ownerRules are the owner's permission
// rules, read before each call so an edit applies at once; none by default.
// checkpoint snapshots a workspace and returns the commit to rewind to; with
// none, steps run without checkpoints. typing says whether the owner is
// typing in a thread, which holds messages from other chats back. now is
// the time file claims lapse by. readEnvFiles is the owner's switch for a
// workspace's .env files, read as each tool call starts so turning it off
// applies at once; by default from $DESK_HOME/permissions.json. yoloSetting
// is the owner's yolo section, read per call; desk's defaults without it.
// freeBytes is the space left on a folder's disk, which YOLO needs. limits
// are the owner's caps, read as each execution starts and on every send to
// another chat; by default from the same file, which tests replace so the
// owner's own file never changes their results. unrecorded lists what a
// checkpoint doesn't keep, for YOLO; by default desk's own snapshot's list.
export type ReplyDeps = {
  db: Database;
  node: string;
  clock: { tick(): string };
  llm: Llm;
  bus: Bus;
  maxTokens: number;
  tools?: ToolDef[];
  stopGraceMs?: number;
  retryDelaysMs?: number[];
  ownerRules?: () => PermissionRule[];
  peerMode?: (workspace: string) => PeerMode;
  yoloSetting?: () => YoloSetting;
  freeBytes?: (folder: string) => number;
  readEnvFiles?: (workspace: string) => boolean;
  limits?: () => Limits;
  checkpoint?: (workspace: string) => Promise<string>;
  unrecorded?: (workspace: string) => Promise<string[] | "too many">;
  changedSince?: (workspace: string, commit: string) => Promise<string[]>;
  typing?: (thread: string) => boolean;
  now?: () => number;
  agents?: AgentBackends; // chats on an agent program (docs/spec/acp.md); builtinAgents by default
};

const STOP_GRACE_MS = 3000;
const DRAIN_GRACE_MS = 60_000;
const STOPPED_OUTPUT = "Stopped by the user before this finished.";
const DRAINED_OUTPUT = "desk restarted after a code change before this ran";
const MOVED_OUTPUT = "Not run: this chat moved to another folder earlier in this step. Call it again to run it in the new folder.";

type RunningReply = {
  executionId: string;
  text: string; // streamed text already sent; see LiveReply
  pending: string;
  flushTimer?: Timer;
  endedCalls: Set<string>;
  controller: AbortController; // aborted by Stop
  stopped: boolean;
  abandoned: Promise<void>; // settles a grace period after Stop
  finished: Promise<void>;
  peer?: PeerStart; // the other chat's message this execution works for
  resumed: boolean; // started by the resume after a restart
  yoloEnd?: YoloEnd; // YOLO's cap or the disk was reached; written with the end
};
type Ended = EventData["execution.ended"];
// A reply cut short by a drain has no end yet: resume ends it after the restart.
const DRAINED = "drained";

export function createReplies(deps: ReplyDeps) {
  const running = new Map<string, RunningReply>();
  // config.home is read at call time, so a test can point it at a temp folder.
  const readEnvFiles = deps.readEnvFiles ?? ((workspace: string) => envFilesReadable(join(config.home, "permissions.json"), workspace));
  const limits = deps.limits ?? (() => loadLimits().limits);
  // Threads a rewind is restoring, each with a promise that settles on release.
  const holds = new Map<string, { released: Promise<void>; release: () => void }>();
  // Set once desk is about to restart: no new model request or tool call starts.
  // A reply started meanwhile is logged and left open, so the next desk answers it.
  let draining = false;
  // Aborted by the drain, to cut a retry wait short.
  const drainStarted = new AbortController();
  const stream: StreamDeps = { llm: deps.llm, bus: deps.bus, retryDelaysMs: deps.retryDelaysMs, isDraining: () => draining, drainStarted: drainStarted.signal };
  // Everything here reads a thread's view: a branch's inherited history, then its own events.
  const cache = createThreadCache(deps.db, deps.bus);
  // Only desk's own snapshot keeps a shadow repo that can say what it doesn't record.
  const unrecorded = deps.unrecorded ?? (deps.checkpoint === snapshot ? unrecordedPaths : undefined);
  // Runs tool calls and is the only writer of their results.
  const { endCalls, endOpenCalls, runCall, checkpointStep } = createCalls({ append, eventsOf: cache.viewOf, readEnvFiles, imagesIn: (thread) => chatImages(deps.db, thread), checkpoint: deps.checkpoint, unrecorded });
  // Asks the owner about calls no rule allows; writes through append and endCalls.
  const asks = createAsks({ db: deps.db, eventsOf: cache.viewOf, ownerRules: deps.ownerRules, peerMode: deps.peerMode, yoloSetting: deps.yoloSetting, append, endCalls });
  // The door to other chats; a message left in one wakes it if it's free.
  // The seam also starts, stops and watches the chats a model starts under this one (docs/spec/child-chats.md).
  const peers = createPeerSeam({ db: deps.db, append, pending: (target) => wake(target), limits: () => limits().peers, children: createChildren({ db: deps.db, bus: deps.bus, llm: deps.llm, append, viewOf: cache.viewOf, limits, replies: { start, stop, isRunning: (target) => running.has(target) } }) });
  const claims = createClaims({ db: deps.db, append, now: deps.now ?? Date.now, titleOf: peers.titleOf, changedSince: deps.changedSince });
  // Each step's folder, and what goes with it: what the model saw there, its claims.
  const contexts = createWorkspaceContexts({ db: deps.db, claims, append, wake, snapshot: deps.checkpoint });
  // A chat on an agent program runs its reply there, through this file's writer and asks.
  const agentTurns = createAgentTurns({ agents: deps.agents, db: deps.db, bus: deps.bus, eventsOf: cache.viewOf, append, endCalls, asks, isDraining: () => draining, checkpoint: deps.checkpoint });

  // In one transaction, published only once it has committed.
  function append(...inputs: AppendInput[]) {
    const write = deps.db.transaction(() => inputs.map((input) => appendEvent(deps.db, deps.node, deps.clock, input)));
    const events = write.immediate();
    for (const event of events) deps.bus.publish({ type: "event", event });
  }

  // Asks the model once, stores its answer and runs the tools it called.
  // Returns how the execution ends, or undefined when the model needs another step.
  async function step(thread: string, reply: RunningReply, defs: ToolDef[], ctx: ToolCtx, stepNumber: number, sideQuestion: boolean): Promise<Ended | undefined> {
    const { executionId } = reply;
    let events = cache.viewOf(thread);
    let request = buildRequest(events, { maxTokens: deps.maxTokens });
    // A chat on an endpoint pins its model's facts in the log before its first
    // request to that model, so a later change to the server's list, a Refresh
    // or a restart never changes the bytes of its requests (invariant 3).
    const { provider } = request;
    const isOnEndpoint = provider !== undefined && provider !== ANTHROPIC;
    if (isOnEndpoint && request.facts === undefined && deps.llm.modelFacts) {
      const facts = await deps.llm.modelFacts(provider, request.model);
      append({ thread, type: "thread.model_facts", data: { model: request.model, ...facts } });
      events = cache.viewOf(thread);
      request = buildRequest(events, { maxTokens: deps.maxTokens });
    }
    // The reply answers what the model saw, not messages that arrive while it streams.
    const parent = conversationOrder(events).at(-1)?.id;

    const result = await streamWithRetries(stream, thread, reply, request, ctx.signal);

    // The answer and its tool.started events go in one transaction, so no crash
    // can leave a tool_use the log doesn't know was started.
    const calls = replyCalls(result.content);
    const stepEvents: AppendInput[] = [{ thread, type: "msg.assistant", parent, data: { executionId, ...result } }];
    for (const call of calls) {
      const data = { executionId, callId: call.id, name: call.name, input: call.input, ...describe(call, defs) };
      stepEvents.push({ thread, type: "tool.started", data });
    }

    // Tools run only on stop_reason "tool_use". Otherwise each call still gets a
    // result in the same transaction, so every tool_use stays paired.
    const isCut = calls.length > 0 && result.stopReason !== "tool_use";
    if (isCut) {
      const output = result.stopReason === "refusal" ? "the reply was refused" : "reply was cut off before this ran";
      const aborted = calls.map((call) => ({ executionId, callId: call.id, status: "aborted" as const, output, ms: 0 }));
      endCalls(thread, reply, aborted, stepEvents);
      reply.text = "";
      return { executionId, outcome: "done", error: `the reply stopped (${result.stopReason}) before its tools ran` };
    }
    // A side question's calls end refused with the reply that made them: none
    // runs, asks or takes a checkpoint (src/branches/btw.ts).
    if (sideQuestion && calls.length > 0) {
      endCalls(thread, reply, refuseCalls(executionId, calls), stepEvents);
      reply.text = "";
      return undefined;
    }
    append(...stepEvents);
    reply.text = "";
    if (calls.length === 0) return { executionId, outcome: "done" };

    const { commit, unrewindable, unrecorded } = await checkpointStep(thread, reply, stepNumber, calls, defs, ctx.workspace);

    for (const batch of batches(calls, defs)) {
      if (reply.stopped || draining) break;
      // A move applies from the next step, so the rest of this one isn't run:
      // a write the model meant for the new folder would land in the old one.
      if (contexts.movedSince(thread, ctx.workspace)) {
        const notRun = calls.filter((call) => !reply.endedCalls.has(call.id));
        endCalls(thread, reply, notRun.map((call) => ({ executionId, callId: call.id, status: "error" as const, output: MOVED_OUTPUT, ms: 0 })));
        break;
      }
      // A tool that ignores Stop is abandoned after the grace period; the
      // single writer then drops its late result.
      const runs = batch.map((call) => runCall(asks, thread, reply, call, defs, ctx, { unrewindable: unrewindable.includes(call), unrecorded }));
      await Promise.race([Promise.all(runs), reply.abandoned]);
    }
    acceptShownChanges(ctx.seen);
    const ranCommand = calls.some((call) => call.name === "run_command");
    if (commit && ranCommand) await claims.afterCommand(thread, ctx.workspace, commit);
    return undefined;
  }

  async function run(thread: string, reply: RunningReply): Promise<Ended | typeof DRAINED> {
    const { executionId } = reply;
    const { peer } = reply;
    append({ thread, type: "execution.started", data: peer ? { executionId, peer } : { executionId } });
    // Building a request grows with the thread, so whoever started the reply,
    // such as POST /messages, answers first.
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (reply.stopped) return { executionId, outcome: "stopped" };
    const events = cache.viewOf(thread);
    // start() launches without reading the thread, so this is where a reply
    // with nothing to answer, such as a queued message behind an execution a
    // drain left open, ends without asking the model.
    if (!needsReply(events)) return { executionId, outcome: "done" };
    const created = events.find((event) => event.type === "thread.created");
    if (!created) throw new Error("thread has no thread.created event");
    const data = created.data as EventData["thread.created"];
    if (agentTurns.handles(data)) return draining ? DRAINED : agentTurns.run(thread, reply, data);

    // Only the thread's pinned tools run; a call to any other is an unknown tool.
    const pinned = new Set((data.tools ?? []).map((tool) => tool.name));
    const defs = (deps.tools ?? builtinTools).filter((def) => pinned.has(def.name));
    // An execution the owner started is its own origin.
    const chain = peer ?? { origin: executionId, originThread: thread, hops: 0 };
    const threads = peers.forExecution({ thread, origin: chain.origin, originThread: chain.originThread, hops: chain.hops, originWorkspace: peer?.originWorkspace });
    const base = { thread, signal: reply.controller.signal, threads, peer };
    const yoloLimits = { db: deps.db, setting: deps.yoloSetting, freeBytes: deps.freeBytes };
    // A side question runs no tools, and the owner caps its steps on their own.
    const sideQuestion = data.kind === "btw";
    const maxSteps = sideQuestion ? limits().btw.maxSteps : limits().replySteps;
    const stepLimit = sideQuestion ? `the side question used its ${maxSteps} steps` : `step limit reached (${maxSteps} steps)`;

    for (let steps = 1; ; steps++) {
      if (draining) return DRAINED;
      // The chat's folder is read before every step, so a move applies from
      // the next one. A folder that became a link ends the reply unasked.
      const ctx = contexts.forStep(thread, base);
      if ("problem" in ctx) return { executionId, outcome: "failed", error: ctx.problem };
      const notInBackground = backgroundRefusal(thread, reply, data.provider, steps);
      if (notInBackground) return { executionId, outcome: "done", error: notInBackground };
      // A drain, a crash or a step that threw skips the check after the step
      // and leaves YOLO on at its cap. So a reply checks before its first
      // step too, or each restart would buy one more step nobody approved.
      if (steps === 1) {
        reply.yoloEnd = yoloEndAfterStep(yoloLimits, thread, ctx.workspace);
        if (reply.yoloEnd) return { executionId, outcome: "done", error: reply.yoloEnd.error };
      }
      const ended = await step(thread, reply, defs, ctx, steps, sideQuestion);
      // YOLO's cap and the disk, after every step, the reply's last included,
      // so YOLO never idles past its cap. Only this file ends the execution.
      reply.yoloEnd = yoloEndAfterStep(yoloLimits, thread, ctx.workspace);
      if (ended) return ended;
      // Before the step limit, so the calls this step skipped get a result.
      if (draining) return DRAINED;
      if (reply.stopped) return { executionId, outcome: "stopped" };
      if (reply.yoloEnd) return { executionId, outcome: "done", error: reply.yoloEnd.error };
      if (steps >= maxSteps) return { executionId, outcome: "done", error: stepLimit };
    }
  }

  // A provider may refuse a step the owner's own message didn't start, such
  // as ChatGPT's plan before the owner allows background use. YOLO's first
  // step still answers the owner's message; its later ones are desk's own.
  function backgroundRefusal(thread: string, reply: RunningReply, provider: string | undefined, steps: number): string | null {
    const isYoloStep = steps > 1 && threadMode(deps.db, thread).mode !== "default";
    const cause = reply.peer ? "peer" : reply.resumed ? "resume" : isYoloStep ? "yolo" : undefined;
    if (!cause || provider === undefined) return null;
    return deps.llm.backgroundRefusal?.(provider, cause) ?? null;
  }

  async function runAndRelease(thread: string, reply: RunningReply) {
    let ended: Ended;
    try {
      const outcome = await run(thread, reply);
      if (outcome === DRAINED) return releaseDrained(thread, reply);
      ended = outcome;
    } catch (err) {
      if (err instanceof DrainedError) return releaseDrained(thread, reply);
      const { executionId } = reply;
      const error = err instanceof Error ? err.message : String(err);
      const isStop = reply.stopped && isAbortError(err);
      ended = isStop ? { executionId, outcome: "stopped" } : { executionId, outcome: "failed", error };
    }
    try {
      // If this throws, the execution stays open and resume repairs it, rather
      // than ending with a tool_use that has no result.
      if (ended.outcome === "failed") endOpenCalls(thread, reply, "the reply failed before this finished; it may or may not have taken effect");
      if (ended.outcome === "stopped") endOpenCalls(thread, reply, STOPPED_OUTPUT);
      // YOLO goes off in the same transaction as the end, whichever end it is.
      const yoloOff: AppendInput[] = reply.yoloEnd ? [{ thread, type: "perm.mode_changed", data: { mode: "default", by: reply.yoloEnd.by } }] : [];
      append(...yoloOff, { thread, type: "execution.ended", data: ended });
    } catch (appendErr) {
      console.error("desk: could not record the end of a reply", appendErr);
    }
    // Released even if recording the end threw, so no thread stays "running".
    running.delete(thread);
    // Stop means stop: anything sent meanwhile waits for the user's next message.
    const isStopped = ended.outcome === "stopped";
    // A clean finish goes on to answer what arrived meanwhile. After a failure,
    // a cut-off reply or the step limit, only a message the model never saw
    // starts another execution, so a broken model can't loop on its own.
    const isClean = ended.outcome === "done" && ended.error === undefined;
    const goesOn = !isStopped && (isClean || endsWithMessageSince(cache.viewOf(thread), reply.executionId));
    settle(thread, reply.peer, goesOn, !isStopped);
  }

  // After an execution ends: go on with what arrived meanwhile, still working
  // for the same message; else answer that message if it asked a question,
  // and take in the next message another chat left.
  function settle(thread: string, peer: PeerStart | undefined, goesOn: boolean, takesNext: boolean, resumed = false) {
    const events = cache.viewOf(thread);
    if (goesOn && needsReply(events)) return launch(thread, peer, resumed);
    if (peer?.kind === "ask") peers.answer(thread, peer, events);
    if (takesNext) takeMessage(thread, events);
  }

  // Another chat's message goes in only when the thread is free: nothing runs
  // or waits to be answered, no rewind holds it and the owner isn't typing.
  // It goes in alone, in an execution of its own.
  function takeMessage(thread: string, events: StoredEvent[]) {
    const isBusy = running.has(thread) || holds.has(thread) || draining || needsReply(events);
    if (isBusy) return;
    const next = nextRelease(events, deps.typing?.(thread) ?? false);
    if (!next) return;
    append({ thread, type: "msg.user", data: next.user });
    launch(thread, next.peer);
  }

  // Leaves the execution open, so the next desk's resume ends it and answers
  // again. Calls the drain kept from running say so, rather than "may have run".
  function releaseDrained(thread: string, reply: RunningReply) {
    try {
      endOpenCalls(thread, reply, DRAINED_OUTPUT);
      // After Stop a tool that ignores it may be abandoned while still running,
      // which is a real cut-off, so only a reply that was not stopped counts as a clean drain.
      if (!reply.stopped) append({ thread, type: "execution.drained", data: { executionId: reply.executionId } });
    } catch (appendErr) {
      console.error("desk: could not record the calls a restart skipped", appendErr);
    }
    running.delete(thread);
  }

  // Called by POST /messages right after it stores a message, so it reads
  // nothing whose cost grows with the thread: run() checks after the handler
  // has answered. A running reply checks for anything new itself when it ends.
  function start(thread: string): void {
    if (running.has(thread)) return;
    launch(thread);
  }

  // Takes in a message another chat left, if the thread is free. Never
  // starts a reply of its own: a chat waiting for its owner, say after a
  // failed reply, waits for the owner.
  function wake(thread: string): void {
    takeMessage(thread, cache.viewOf(thread));
  }

  function launch(thread: string, peer?: PeerStart, resumed = false): void {
    const controller = new AbortController();
    const abandoned = new Promise<void>((resolve) => {
      controller.signal.addEventListener("abort", () => setTimeout(resolve, deps.stopGraceMs ?? STOP_GRACE_MS), { once: true });
    });
    const executionId = crypto.randomUUID();
    const reply: RunningReply = { executionId, text: "", pending: "", endedCalls: new Set(), controller, stopped: false, abandoned, finished: Promise.resolve(), peer, resumed };
    running.set(thread, reply);
    reply.finished = runAndRelease(thread, reply);
  }

  // A rewind holds its thread while it restores files: messages sent meanwhile
  // wait (untilReleased), so no reply starts and each is stored after the
  // rewind's note. Releasing starts nothing, since a thread stopped with tool
  // results last still waits for the owner. False when a reply is running or
  // another rewind holds the thread. False during a drain too: a drained reply
  // has left `running` with its execution open, and what a hold lets in (a
  // rewind, a move) would land in the middle of it, unseen by the model.
  function hold(thread: string): boolean {
    if (draining || running.has(thread) || holds.has(thread)) return false;
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    holds.set(thread, { released, release });
    return true;
  }

  function release(thread: string): void {
    holds.get(thread)?.release();
    holds.delete(thread);
  }

  async function untilReleased(thread: string): Promise<void> {
    await holds.get(thread)?.released;
  }

  // Resolves once the stopped execution has ended; false when nothing was running.
  async function stopOne(thread: string): Promise<boolean> {
    const reply = running.get(thread);
    if (!reply) return false;
    reply.stopped = true;
    reply.controller.abort();
    await reply.finished;
    return true;
  }

  // Stop in the chat where a chain of messages began reaches the whole chain:
  // its messages still waiting are withdrawn, and the executions working for
  // it are withdrawn and stopped, so they go unanswered. False when nothing
  // was running or waiting.
  async function stop(thread: string): Promise<boolean> {
    const origin = peers.originBegunIn(thread);
    const isInChain = (other: string, reply: RunningReply) => other !== thread && origin !== undefined && reply.peer?.origin === origin;
    const chain = [...running.entries()].filter(([other, reply]) => isInChain(other, reply));
    const working = chain.map(([other, reply]) => ({ thread: other, message: reply.peer!.message }));
    const withdrew = origin !== undefined && peers.withdraw(origin, working);
    const stopped = await Promise.all([thread, ...chain.map(([other]) => other)].map(stopOne));
    return withdrew || stopped.includes(true);
  }

  function resume(): void {
    const settleResumed = (thread: string, peer: PeerStart | undefined, goesOn: boolean, takesNext: boolean) => settle(thread, peer, goesOn, takesNext, true);
    resumeAfterRestart({ db: deps.db, eventsOf: cache.viewOf, append, endCalls, endOpenCalls, tools: deps.tools ?? builtinTools, settle: settleResumed, answerUnanswered: peers.answerUnanswered, wake });
  }

  // Lets running tool calls, a streaming model turn and a rewind restoring
  // files end, up to the grace period, before desk exits for a restart.
  // Whatever still runs then is cut, and the next desk's resume repairs it
  // from the log. A rewind cut short has no checkpoint.restored to repair from.
  async function drain(graceMs = DRAIN_GRACE_MS): Promise<void> {
    draining = true;
    drainStarted.abort();
    asks.cancelWaiting();
    const replies = [...running.values()].map((reply) => reply.finished);
    const rewinds = [...holds.values()].map((held) => held.released);
    const finishing = Promise.all([...replies, ...rewinds]);
    let timer: Timer | undefined;
    const deadline = new Promise<void>((resolve) => (timer = setTimeout(resolve, graceMs)));
    await Promise.race([finishing, deadline]);
    clearTimeout(timer);
  }

  return {
    start,
    wake,
    stop,
    resume,
    answer: asks.answer,
    hold,
    release,
    untilReleased,
    drain,
    isRunning(thread: string): boolean {
      return running.has(thread);
    },
    snapshots(): ServerFrame[] {
      const frames: ServerFrame[] = [];
      for (const [thread, reply] of running) {
        frames.push({ type: "live.snapshot", thread, executionId: reply.executionId, text: reply.text });
      }
      return frames;
    },
  };
}
