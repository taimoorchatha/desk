// Runs one model reply at a time per thread and is the only place that knows
// whether a thread is running. Everything it writes goes through the event log
// and is published on the bus; streamed text lives here only while it runs.
import type { Database } from "bun:sqlite";
import type { Bus } from "../bus.ts";
import { appendEvent, threadEvents } from "../store/events.ts";
import type { AppendInput, Llm, LlmEvent, ServerFrame } from "../types.ts";
import { buildRequest, conversationOrder } from "./request.ts";

export type ReplyDeps = { db: Database; node: string; clock: { tick(): string }; llm: Llm; bus: Bus };

const DEFAULT_MAX_TOKENS = 64000;

type RunningReply = { executionId: string; text: string; runAgain: boolean };

export function createReplies(deps: ReplyDeps) {
  const running = new Map<string, RunningReply>();

  function append(input: AppendInput) {
    const event = appendEvent(deps.db, deps.node, deps.clock, input);
    deps.bus.publish({ type: "event", event });
    return event;
  }

  async function run(thread: string, reply: RunningReply) {
    const { executionId } = reply;
    append({ thread, type: "execution.started", data: { executionId } });

    function onEvent(llmEvent: LlmEvent) {
      if (llmEvent.type === "status") {
        deps.bus.publish({ type: "live.status", thread, executionId, text: llmEvent.text });
        return;
      }
      reply.text += llmEvent.delta;
      deps.bus.publish({ type: "live.text", thread, executionId, delta: llmEvent.delta });
    }

    const events = threadEvents(deps.db, thread);
    const request = buildRequest(events, { maxTokens: DEFAULT_MAX_TOKENS });
    // The reply answers what the model saw, not messages that arrive while it streams.
    const answered = conversationOrder(events).at(-1)?.id;
    const result = await deps.llm.stream(request, onEvent, new AbortController().signal);

    // A refusal is still a finished reply; the client shows its stop reason.
    append({
      thread,
      type: "msg.assistant",
      parent: answered,
      data: { executionId, ...result },
    });
    append({ thread, type: "execution.ended", data: { executionId, outcome: "done" } });
  }

  async function runAndRelease(thread: string, reply: RunningReply) {
    try {
      await run(thread, reply);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      const data = { executionId: reply.executionId, outcome: "failed", error };
      try {
        append({ thread, type: "execution.ended", data });
      } catch (appendErr) {
        console.error("desk: could not record a failed reply", appendErr);
      }
    } finally {
      // Released even if recording the failure threw, so no thread stays "running".
      running.delete(thread);
      if (reply.runAgain) start(thread);
    }
  }

  function start(thread: string): void {
    const current = running.get(thread);
    if (current) {
      current.runAgain = true;
      return;
    }
    const reply: RunningReply = { executionId: crypto.randomUUID(), text: "", runAgain: false };
    running.set(thread, reply);
    void runAndRelease(thread, reply);
  }

  return {
    start,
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
