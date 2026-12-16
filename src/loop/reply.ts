// Runs one model reply at a time per thread and is the only place that knows
// whether a thread is running. A reply is an execution of steps: each step asks
// the model, stores its answer with the tool calls it made, then runs them.
// Everything it writes goes through the event log and is published on the bus;
// streamed text lives here only while it runs.
import type Anthropic from "@anthropic-ai/sdk";
import { APIUserAbortError } from "@anthropic-ai/sdk";
import type { Database } from "bun:sqlite";
import type { Bus } from "../bus.ts";
import { appendEvent, threadEvents } from "../store/events.ts";
import { builtinTools, runTool } from "../tools/registry.ts";
import type { AppendInput, EventData, Llm, LlmEvent, LlmRequest, LlmResult, ServerFrame, StoredEvent, ToolCtx, ToolDef, ToolKind } from "../types.ts";
import { buildRequest, conversationOrder } from "./request.ts";
import { isRetryable, RETRY_DELAYS_MS, retryAfterMs, waitToRetry } from "./retry.ts";

// tools defaults to builtinTools; stopGraceMs to 3 s and retryDelaysMs to
// 1, 4 and 15 s (tests shorten them).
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
};

const MAX_STEPS = 100;
const MAX_PARALLEL = 8;
const STOP_GRACE_MS = 3000;
const STOPPED_OUTPUT = "Stopped by the user before this finished.";
const RESTARTED_OUTPUT = "desk restarted before this finished; it may or may not have taken effect";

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
  function endOpenCalls(thread: string, reply: CallLedger, output: string) {
    const { executionId } = reply;
    const aborted: EventData["tool.ended"][] = [];
    for (const event of threadEvents(deps.db, thread)) {
      const started = event.data as EventData["tool.started"];
      const isThisExecution = event.type === "tool.started" && started.executionId === executionId;
      if (isThisExecution) aborted.push({ executionId, callId: started.callId, status: "aborted", output, ms: 0 });
    }
    endCalls(thread, reply, aborted);
  }

  async function runCall(thread: string, reply: RunningReply, call: ToolCall, defs: ToolDef[], ctx: ToolCtx) {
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
        await waitToRetry(waitMs, signal);
      }
    }
  }

  // Asks the model once, stores its answer and runs the tools it called.
  // Returns how the execution ends, or undefined when the model needs another step.
  async function step(thread: string, reply: RunningReply, defs: ToolDef[], ctx: ToolCtx): Promise<Ended | undefined> {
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

    for (const batch of batches(calls, defs)) {
      if (reply.stopped) break;
      // A tool that ignores Stop is abandoned after the grace period; the
      // single writer then drops its late result.
      await Promise.race([Promise.all(batch.map((call) => runCall(thread, reply, call, defs, ctx))), reply.abandoned]);
    }
    return undefined;
  }

  async function run(thread: string, reply: RunningReply): Promise<Ended> {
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
      const ended = await step(thread, reply, defs, ctx);
      if (ended) return ended;
      if (reply.stopped) return { executionId, outcome: "stopped" };
      if (steps >= MAX_STEPS) return { executionId, outcome: "done", error: "step limit reached" };
    }
  }

  async function runAndRelease(thread: string, reply: RunningReply) {
    let ended: Ended;
    try {
      ended = await run(thread, reply);
    } catch (err) {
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

  return {
    start,
    stop,
    resume,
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
