// One model call of a reply, streamed live: its text and status go out on the
// bus as they arrive, and a call that failed for a passing reason is retried,
// showing each wait.
import { APIUserAbortError } from "@anthropic-ai/sdk";
import type { Bus } from "../bus.ts";
import { noteRateLimit } from "../pool/rate-limits.ts";
import type { Llm, LlmEvent, LlmRequest, LlmResult } from "../types.ts";
import { isRetryable, RETRY_DELAYS_MS, rateLimitStatus, retryAfterMs, waitToRetry } from "./retry.ts";

// drainStarted is aborted by the drain, to cut a retry wait short.
export type StreamDeps = {
  llm: Llm;
  bus: Bus;
  retryDelaysMs?: number[];
  isDraining: () => boolean;
  drainStarted: AbortSignal;
};

// Deltas go out together, at most one frame per reply every FLUSH_MS, so a
// fast stream costs desk and each tab a frame per screen refresh, not per delta.
const FLUSH_MS = 16;

// The running reply's streamed text. text holds only what has gone out, and a
// tab that joins gets it as a snapshot, so the pending text reaches that tab
// once, in the next frame.
export type LiveReply = { executionId: string; text: string; pending: string; flushTimer?: Timer };

// Sends the text gathered since the last frame as one live.text.
export function flush(bus: Bus, thread: string, reply: LiveReply) {
  clearTimeout(reply.flushTimer);
  reply.flushTimer = undefined;
  if (reply.pending === "") return;
  bus.publish({ type: "live.text", thread, executionId: reply.executionId, delta: reply.pending });
  reply.text += reply.pending;
  reply.pending = "";
}

// A delta of the reply's text: it goes out with the next frame. An agent
// chat's text streams through here too (src/agents/turn.ts).
export function liveText(bus: Bus, thread: string, reply: LiveReply, delta: string) {
  reply.pending += delta;
  reply.flushTimer ??= setTimeout(() => flush(bus, thread, reply), FLUSH_MS);
}

// Stop aborts the model call: the fake model rejects with a DOMException
// AbortError, the SDK with its own APIUserAbortError (#7).
export function isAbortError(err: unknown): boolean {
  if (err instanceof APIUserAbortError) return true;
  return err instanceof Error && err.name === "AbortError";
}

// Thrown when a drain catches a reply waiting to retry, to leave it open as DRAINED.
export class DrainedError extends Error {}

// The last text goes out before the call returns or throws, so before the
// reply is stored. A retry starts the answer over: the text streamed so far
// is cleared, and what was pending is never sent.
export async function streamWithRetries(
  deps: StreamDeps,
  thread: string,
  reply: LiveReply,
  request: LlmRequest,
  signal: AbortSignal,
): Promise<LlmResult> {
  const { executionId } = reply;
  function onEvent(llmEvent: LlmEvent) {
    if (llmEvent.type === "status") {
      flush(deps.bus, thread, reply);
      deps.bus.publish({ type: "live.status", thread, executionId, text: llmEvent.text });
      return;
    }
    liveText(deps.bus, thread, reply, llmEvent.delta);
  }

  const delays = deps.retryDelaysMs ?? RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    if (deps.isDraining()) throw new DrainedError();
    try {
      const result = await deps.llm.stream(request, onEvent, signal);
      flush(deps.bus, thread, reply);
      return result;
    } catch (err) {
      const canRetry = attempt < delays.length && !signal.aborted && isRetryable(err);
      if (!canRetry) {
        flush(deps.bus, thread, reply);
        throw err;
      }
      const waitMs = retryAfterMs(err) ?? delays[attempt]!;
      const limited = rateLimitStatus(err);
      if (limited) noteRateLimit(request.model, limited);
      const reason = err instanceof Error ? err.message : String(err);
      clearTimeout(reply.flushTimer);
      reply.flushTimer = undefined;
      reply.pending = "";
      reply.text = "";
      deps.bus.publish({ type: "live.snapshot", thread, executionId, text: "" });
      const text = `${reason}; retrying in ${Math.ceil(waitMs / 1000)}s (${attempt + 1} of ${delays.length})`;
      deps.bus.publish({ type: "live.status", thread, executionId, text });
      // A drain ends the wait early; the next attempt then sends nothing.
      const waitSignal = AbortSignal.any([signal, deps.drainStarted]);
      await waitToRetry(waitMs, waitSignal).catch((waitErr) => {
        if (signal.aborted) throw waitErr;
      });
    }
  }
}
