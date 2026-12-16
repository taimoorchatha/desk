// Runs one model reply at a time per thread and is the only place that knows
// whether a thread is running. A reply is an execution of steps: each step asks
// the model, stores its answer with the tool calls it made, then runs them.
// Everything it writes goes through the event log and is published on the bus;
// streamed text lives here only while it runs.
import type Anthropic from "@anthropic-ai/sdk";
import { APIUserAbortError } from "@anthropic-ai/sdk";
import type { Database } from "bun:sqlite";
import type { Bus } from "../bus.ts";
import { alwaysRule, check, threadRules } from "../permissions/rules.ts";
import { appendEvent, threadEvents } from "../store/events.ts";
import { builtinTools, runTool } from "../tools/registry.ts";
import type { AppendInput, EventData, Llm, LlmEvent, LlmRequest, LlmResult, PermissionDecision, PermissionRule } from "../types.ts";
import type { ServerFrame, StoredEvent, ToolCtx, ToolDef, ToolKind } from "../types.ts";
import { buildRequest, conversationOrder } from "./request.ts";
import { isRetryable, RETRY_DELAYS_MS, retryAfterMs, waitToRetry } from "./retry.ts";

// tools defaults to builtinTools; stopGraceMs to 3 s and retryDelaysMs to
// 1, 4 and 15 s (tests shorten them). ownerRules are the owner's permission
// rules, read before each call so an edit applies at once; none by default.
// checkpoint snapshots a workspace and returns the commit to rewind to; with
// none, steps run without checkpoints.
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
  checkpoint?: (workspace: string) => Promise<string>;
};

const MAX_STEPS = 100;
const MAX_PARALLEL = 8;
const STOP_GRACE_MS = 3000;
const DRAIN_GRACE_MS = 60_000;
const STOPPED_OUTPUT = "Stopped by the user before this finished.";
const RESTARTED_OUTPUT = "desk restarted before this finished; it may or may not have taken effect";
const DENIED_BY_OWNER = "The owner denied this.";
const DENIED_BY_RULE = "A permission rule refused this.";
const DRAINED_OUTPUT = "desk restarted after a code change before this ran";

type RunningReply = {
  executionId: string;
  text: string;
  endedCalls: Set<string>;
  controller: AbortController; // aborted by Stop
  stopped: boolean;
  abandoned: Promise<void>; // settles a grace period after Stop
  finished: Promise<void>;
};
// What the single writer needs: after a restart only the log has it.
type CallLedger = Pick<RunningReply, "executionId" | "endedCalls">;
type ToolCall = Anthropic.ToolUseBlock;
type Ended = EventData["execution.ended"];
type Asked = EventData["perm.asked"];
type Answered = EventData["perm.answered"];
type Answer = Exclude<PermissionDecision, "cancelled">;
// A reply cut short by a drain has no end yet: resume ends it after the restart.
const DRAINED = "drained";
// Thrown when a drain catches a reply waiting to retry, to leave it open as DRAINED.
class DrainedError extends Error {}

// True when the conversation ends with something the model hasn't answered. A
// queued message still waiting for its execution isn't in the order yet.
export function needsReply(events: StoredEvent[]): boolean {
  const last = conversationOrder(events).at(-1);
  return last?.type === "msg.user" || last?.type === "tool.ended";
}

// Stop aborts the model call: the fake model rejects with a DOMException
// AbortError, the SDK with its own APIUserAbortError (#7).
export function isAbortError(err: unknown): boolean {
  if (err instanceof APIUserAbortError) return true;
  return err instanceof Error && err.name === "AbortError";
}

// Neighbouring calls that change nothing run together; any other call runs alone.
function batches(calls: ToolCall[], defs: ToolDef[]): ToolCall[][] {
  const groups: { parallel: boolean; calls: ToolCall[] }[] = [];
  for (const call of calls) {
    const parallel = defs.find((def) => def.name === call.name)?.parallel === true;
    const group = groups.at(-1);
    const joinsGroup = group !== undefined && parallel && group.parallel && group.calls.length < MAX_PARALLEL;
    if (joinsGroup) group.calls.push(call);
    else groups.push({ parallel, calls: [call] });
  }
  return groups.map((group) => group.calls);
}

// The timeline line for a call; one the tool can't parse still gets a title.
function describe(call: ToolCall, defs: ToolDef[]): { title: string; kind: ToolKind } {
  const def = defs.find((candidate) => candidate.name === call.name);
  if (!def) return { title: call.name, kind: "other" };
  try {
    return { title: def.title(def.parse(call.input)), kind: def.kind };
  } catch {
    return { title: call.name, kind: def.kind };
  }
}

export function createReplies(deps: ReplyDeps) {
  const running = new Map<string, RunningReply>();
  // Files each thread's model has read or written. Memory only, so after a
  // restart a file must be read again before it can be changed.
  const seenByThread = new Map<string, Map<string, string>>();
  // Asks waiting for the owner, by askId: each resolves its call's wait.
  const waiting = new Map<string, (decision: PermissionDecision) => void>();
  // Threads a rewind is restoring, each with a promise that settles on release.
  const holds = new Map<string, { released: Promise<void>; release: () => void }>();
  // Set once desk is about to restart: no new model request or tool call starts.
  // A reply started meanwhile is logged and left open, so the next desk answers it.
  let draining = false;
  // Aborted by the drain, to cut a retry wait short.
  const drainStarted = new AbortController();

  // In one transaction, published only once it has committed.
  function append(...inputs: AppendInput[]) {
    const write = deps.db.transaction(() => inputs.map((input) => appendEvent(deps.db, deps.node, deps.clock, input)));
    const events = write.immediate();
    for (const event of events) deps.bus.publish({ type: "event", event });
  }

  // The only writer of tool.ended. A call that already ended is skipped, so
  // whichever writer comes first wins. `alongWith` goes in the same transaction.
  function endCalls(thread: string, reply: CallLedger, results: EventData["tool.ended"][], alongWith: AppendInput[] = []) {
    const fresh = results.filter((result) => !reply.endedCalls.has(result.callId));
    append(...alongWith, ...fresh.map((data): AppendInput => ({ thread, type: "tool.ended", data })));
    // Only once written, so a failed write leaves the call open for another writer.
    for (const result of fresh) reply.endedCalls.add(result.callId);
  }

  // Ends every call of this execution that has no result yet, so each tool_use
  // stays paired when the execution stops early. Late results are then skipped.
  // An ask still open is answered "cancelled" in the same transaction.
  function endOpenCalls(thread: string, reply: CallLedger, output: string) {
    const { executionId } = reply;
    const events = threadEvents(deps.db, thread);
    const answered = new Set(events.filter((event) => event.type === "perm.answered").map((event) => (event.data as Answered).askId));
    const aborted: EventData["tool.ended"][] = [];
    const cancelled: AppendInput[] = [];
    for (const event of events) {
      const started = event.data as EventData["tool.started"];
      const isThisExecution = event.type === "tool.started" && started.executionId === executionId;
      if (isThisExecution) aborted.push({ executionId, callId: started.callId, status: "aborted", output, ms: 0 });
      const asked = event.data as Asked;
      const isOpenAsk = event.type === "perm.asked" && asked.executionId === executionId && !answered.has(asked.askId);
      if (isOpenAsk) cancelled.push({ thread, type: "perm.answered", data: { askId: asked.askId, decision: "cancelled" } });
    }
    endCalls(thread, reply, aborted, cancelled);
  }

  // Resolves with the owner's answer, or "cancelled" once Stop fires; the stop
  // path then records the cancellation along with the aborted call.
  function waitForAnswer(askId: string, signal: AbortSignal): Promise<PermissionDecision> {
    return new Promise((resolve) => {
      function onAbort() {
        waiting.delete(askId);
        resolve("cancelled");
      }
      signal.addEventListener("abort", onAbort, { once: true });
      waiting.set(askId, (decision) => {
        signal.removeEventListener("abort", onAbort);
        waiting.delete(askId);
        resolve(decision);
      });
    });
  }

  // True when the call may run, after asking the owner if the rules say so. A
  // refused call is ended here; one whose ask Stop cancelled is left to the
  // stop path, which ends it.
  async function mayRun(thread: string, reply: RunningReply, call: ToolCall, workspace: string): Promise<boolean> {
    const { executionId } = reply;
    const rules = { owner: deps.ownerRules?.() ?? [], thread: threadRules(threadEvents(deps.db, thread)) };
    const { effect, summary, asks } = check(rules.owner, rules.thread, call.name, call.input, workspace);
    if (effect === "allow") return true;
    const refuse = (output: string) => endCalls(thread, reply, [{ executionId, callId: call.id, status: "error", output, ms: 0 }]);
    if (effect === "deny") {
      refuse(DENIED_BY_RULE);
      return false;
    }
    if (reply.stopped) return false;

    const askId = crypto.randomUUID();
    const reason = asks.includes("network") ? "The command asks for network access." : `No rule allows ${call.name} here.`;
    const owner = waitForAnswer(askId, reply.controller.signal);
    const data: Asked = { executionId, callId: call.id, askId, tool: call.name, reason, summary, asks };
    append({ thread, type: "perm.asked", data });
    const decision = await owner;
    if (decision === "deny") refuse(DENIED_BY_OWNER);
    return decision === "allow_once" || decision === "allow_always";
  }

  // The owner's answer to an ask: "unknown" when this thread never asked it,
  // "closed" when it is already answered or its call has ended.
  function answer(thread: string, askId: string, decision: Answer): "answered" | "unknown" | "closed" {
    const events = threadEvents(deps.db, thread);
    const asked = events.find((event) => event.type === "perm.asked" && (event.data as Asked).askId === askId);
    if (!asked) return "unknown";
    const { callId, tool, asks } = asked.data as Asked;
    const isAnswered = events.some((event) => event.type === "perm.answered" && (event.data as Answered).askId === askId);
    const hasEnded = events.some((event) => event.type === "tool.ended" && (event.data as EventData["tool.ended"]).callId === callId);
    const resolve = waiting.get(askId);
    if (isAnswered || hasEnded || !resolve) return "closed";

    const writes: AppendInput[] = [{ thread, type: "perm.answered", data: { askId, decision } }];
    if (decision === "allow_always") {
      for (const resource of asks) writes.push({ thread, type: "perm.rule", data: { rule: alwaysRule({ tool, resource }) } });
    }
    append(...writes);
    resolve(decision);
    return "answered";
  }

  async function runCall(thread: string, reply: RunningReply, call: ToolCall, defs: ToolDef[], ctx: ToolCtx) {
    if (!(await mayRun(thread, reply, call, ctx.workspace))) return;
    const startedAt = Date.now();
    const result = await runTool(defs, { name: call.name, input: call.input }, ctx);
    const ms = Date.now() - startedAt;
    const { executionId } = reply;
    // A tool that obeys Stop returns before the stop path ends the open calls,
    // so its result is the one kept: it must still show as aborted. Its own
    // output stays, since it says what the tool did before it stopped.
    const status = reply.stopped ? "aborted" : result.status;
    const data: EventData["tool.ended"] = { executionId, callId: call.id, status, output: result.output, ms };
    if (result.display) data.display = result.display;
    endCalls(thread, reply, [data]);
  }

  // Retries a model call that failed for a passing reason, showing each wait.
  // A retry starts the answer over, so the text streamed so far is cleared.
  async function streamWithRetries(
    thread: string,
    reply: RunningReply,
    request: LlmRequest,
    onEvent: (e: LlmEvent) => void,
    signal: AbortSignal,
  ): Promise<LlmResult> {
    const { executionId } = reply;
    const delays = deps.retryDelaysMs ?? RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
      if (draining) throw new DrainedError();
      try {
        return await deps.llm.stream(request, onEvent, signal);
      } catch (err) {
        const canRetry = attempt < delays.length && !signal.aborted && isRetryable(err);
        if (!canRetry) throw err;
        const waitMs = retryAfterMs(err) ?? delays[attempt]!;
        const reason = err instanceof Error ? err.message : String(err);
        reply.text = "";
        deps.bus.publish({ type: "live.snapshot", thread, executionId, text: "" });
        const text = `${reason}; retrying in ${Math.ceil(waitMs / 1000)}s (${attempt + 1} of ${delays.length})`;
        deps.bus.publish({ type: "live.status", thread, executionId, text });
        // A drain ends the wait early; the next attempt then sends nothing.
        const waitSignal = AbortSignal.any([signal, drainStarted.signal]);
        await waitToRetry(waitMs, waitSignal).catch((waitErr) => {
          if (signal.aborted) throw waitErr;
        });
      }
    }
  }

  // Records the workspace before a step that may change it, so the owner can
  // rewind to there. A failed snapshot is reported and the step still runs:
  // the owner asked for the work, and rewind is the fallback, not the gate.
  async function checkpoint(thread: string, reply: RunningReply, stepNumber: number, workspace: string) {
    if (!deps.checkpoint || workspace === "") return;
    try {
      const commit = await deps.checkpoint(workspace);
      append({ thread, type: "checkpoint.created", data: { executionId: reply.executionId, step: stepNumber, commit } });
    } catch (err) {
      console.error(`desk: no checkpoint before step ${stepNumber} of thread ${thread}`, err);
    }
  }

  // Asks the model once, stores its answer and runs the tools it called.
  // Returns how the execution ends, or undefined when the model needs another step.
  async function step(thread: string, reply: RunningReply, defs: ToolDef[], ctx: ToolCtx, stepNumber: number): Promise<Ended | undefined> {
    const { executionId } = reply;
    const events = threadEvents(deps.db, thread);
    const request = buildRequest(events, { maxTokens: deps.maxTokens });
    // The reply answers what the model saw, not messages that arrive while it streams.
    const parent = conversationOrder(events).at(-1)?.id;

    function onEvent(llmEvent: LlmEvent) {
      if (llmEvent.type === "status") {
        deps.bus.publish({ type: "live.status", thread, executionId, text: llmEvent.text });
        return;
      }
      reply.text += llmEvent.delta;
      deps.bus.publish({ type: "live.text", thread, executionId, delta: llmEvent.delta });
    }
    const result = await streamWithRetries(thread, reply, request, onEvent, ctx.signal);

    // The answer and its tool.started events go in one transaction, so no crash
    // can leave a tool_use the log doesn't know was started.
    const calls = result.content.filter((block) => block.type === "tool_use");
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
    append(...stepEvents);
    reply.text = "";
    if (calls.length === 0) return { executionId, outcome: "done" };

    const changesThings = calls.some((call) => defs.find((def) => def.name === call.name)?.parallel === false);
    if (changesThings) await checkpoint(thread, reply, stepNumber, ctx.workspace);

    for (const batch of batches(calls, defs)) {
      if (reply.stopped || draining) break;
      // A tool that ignores Stop is abandoned after the grace period; the
      // single writer then drops its late result.
      await Promise.race([Promise.all(batch.map((call) => runCall(thread, reply, call, defs, ctx))), reply.abandoned]);
    }
    return undefined;
  }

  async function run(thread: string, reply: RunningReply): Promise<Ended | typeof DRAINED> {
    const { executionId } = reply;
    append({ thread, type: "execution.started", data: { executionId } });
    const created = threadEvents(deps.db, thread).find((event) => event.type === "thread.created");
    if (!created) throw new Error("thread has no thread.created event");
    const data = created.data as EventData["thread.created"];

    // Only the thread's pinned tools run; a call to any other is an unknown tool.
    // A thread from before M2 pins none, so its missing workspace is never used.
    const pinned = new Set((data.tools ?? []).map((tool) => tool.name));
    const defs = (deps.tools ?? builtinTools).filter((def) => pinned.has(def.name));
    const seen = seenByThread.get(thread) ?? new Map<string, string>();
    seenByThread.set(thread, seen);
    const ctx: ToolCtx = { workspace: data.workspace ?? "", thread, signal: reply.controller.signal, seen };

    for (let steps = 1; ; steps++) {
      if (draining) return DRAINED;
      const ended = await step(thread, reply, defs, ctx, steps);
      if (ended) return ended;
      // Before the step limit, so the calls this step skipped get a result.
      if (draining) return DRAINED;
      if (reply.stopped) return { executionId, outcome: "stopped" };
      if (steps >= MAX_STEPS) return { executionId, outcome: "done", error: "step limit reached" };
    }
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
      append({ thread, type: "execution.ended", data: ended });
    } catch (appendErr) {
      console.error("desk: could not record the end of a reply", appendErr);
    }
    // Released even if recording the end threw, so no thread stays "running".
    running.delete(thread);
    // Stop means stop: anything sent meanwhile waits for the user's next message.
    if (ended.outcome === "stopped") return;
    // A clean finish goes on to answer what arrived meanwhile. After a failure,
    // a cut-off reply or the step limit, only a message the model never saw
    // starts another execution, so a broken model can't loop on its own.
    const isClean = ended.outcome === "done" && ended.error === undefined;
    if (isClean || endsWithMessageSince(thread, reply.executionId)) start(thread);
  }

  // Leaves the execution open, so the next desk's resume ends it and answers
  // again. Calls the drain kept from running say so, rather than "may have run".
  function releaseDrained(thread: string, reply: RunningReply) {
    try {
      endOpenCalls(thread, reply, DRAINED_OUTPUT);
    } catch (appendErr) {
      console.error("desk: could not record the calls a restart skipped", appendErr);
    }
    running.delete(thread);
  }

  // True when the conversation ends with a user message stored after this
  // execution started, which none of its requests could have held.
  function endsWithMessageSince(thread: string, executionId: string): boolean {
    const events = threadEvents(deps.db, thread);
    const started = events.find((event) => event.type === "execution.started" && (event.data as { executionId: string }).executionId === executionId);
    const last = conversationOrder(events).at(-1);
    if (!started || last?.type !== "msg.user") return false;
    return last.cursor > started.cursor;
  }

  function start(thread: string): void {
    // A running reply checks for anything new itself when it ends.
    if (running.has(thread)) return;
    if (!needsReply(threadEvents(deps.db, thread))) return;
    const controller = new AbortController();
    const abandoned = new Promise<void>((resolve) => {
      controller.signal.addEventListener("abort", () => setTimeout(resolve, deps.stopGraceMs ?? STOP_GRACE_MS), { once: true });
    });
    const executionId = crypto.randomUUID();
    const reply: RunningReply = { executionId, text: "", endedCalls: new Set(), controller, stopped: false, abandoned, finished: Promise.resolve() };
    running.set(thread, reply);
    reply.finished = runAndRelease(thread, reply);
  }

  // A rewind holds its thread while it restores files: messages sent meanwhile
  // wait (untilReleased), so no reply starts and each is stored after the
  // rewind's note. Releasing starts nothing, since a thread stopped with tool
  // results last still waits for the owner. False when a reply is running or
  // another rewind holds the thread.
  function hold(thread: string): boolean {
    if (running.has(thread) || holds.has(thread)) return false;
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
  async function stop(thread: string): Promise<boolean> {
    const reply = running.get(thread);
    if (!reply) return false;
    reply.stopped = true;
    reply.controller.abort();
    await reply.finished;
    return true;
  }

  // Ends each execution a previous desk left open when it died, then answers
  // what still needs a reply. A tool is never run again: it may have acted.
  function resume(): void {
    const open = deps.db
      .query<{ thread: string; executionId: string }, []>(
        `SELECT thread, json_extract(raw, '$.data.executionId') AS executionId FROM events
         WHERE type = 'execution.started' AND json_extract(raw, '$.data.executionId') NOT IN
           (SELECT json_extract(raw, '$.data.executionId') FROM events WHERE type = 'execution.ended')
         ORDER BY cursor`,
      )
      .all();
    for (const { thread, executionId } of open) {
      const endedCalls = new Set<string>();
      for (const event of threadEvents(deps.db, thread)) {
        const ended = event.data as EventData["tool.ended"];
        if (event.type === "tool.ended" && ended.executionId === executionId) endedCalls.add(ended.callId);
      }
      endOpenCalls(thread, { executionId, endedCalls }, RESTARTED_OUTPUT);
      append({ thread, type: "execution.ended", data: { executionId, outcome: "cut" } });
    }
    for (const { thread } of open) start(thread);
  }

  // Lets running tool calls and a streaming model turn end, up to the grace
  // period, before desk exits for a restart. Whatever still runs then is cut,
  // and the next desk's resume repairs it from the log.
  async function drain(graceMs = DRAIN_GRACE_MS): Promise<void> {
    draining = true;
    drainStarted.abort();
    const finishing = Promise.all([...running.values()].map((reply) => reply.finished));
    let timer: Timer | undefined;
    const deadline = new Promise<void>((resolve) => (timer = setTimeout(resolve, graceMs)));
    await Promise.race([finishing, deadline]);
    clearTimeout(timer);
  }

  return {
    start,
    stop,
    resume,
    answer,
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
