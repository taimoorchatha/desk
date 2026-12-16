// Streamed text goes out at most once per 16 ms per reply, on a fake clock.
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { createBus } from "../../src/bus.ts";
import { type LiveReply, streamWithRetries } from "../../src/loop/stream.ts";
import type { Llm, LlmEvent, LlmRequest, LlmResult, ServerFrame } from "../../src/types.ts";

const request: LlmRequest = { model: "m", effort: "medium", system: "s", messages: [], tools: [], maxTokens: 1 };
const result: LlmResult = { model: "m", content: [], stopReason: "end_turn", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
let frames: ServerFrame[];
let reply: LiveReply;

beforeEach(() => {
  jest.useFakeTimers();
  frames = [];
  reply = { executionId: "e1", text: "", pending: "" };
});
afterEach(() => jest.useRealTimers());

// Streams through the stub; `play` sends deltas and moves the clock.
function stream(play: (onEvent: (e: LlmEvent) => void) => void, signal = new AbortController().signal) {
  const bus = createBus();
  bus.subscribe((frame) => frames.push(frame));
  const llm: Llm = {
    listModels: async () => [],
    stream: async (_req, onEvent, callSignal) => {
      play(onEvent);
      if (callSignal.aborted) throw new DOMException("stopped", "AbortError");
      return result;
    },
  };
  const deps = { llm, bus, isDraining: () => false, drainStarted: new AbortController().signal };
  return streamWithRetries(deps, "t1", reply, request, signal);
}

const texts = () => frames.flatMap((frame) => (frame.type === "live.text" ? [frame.delta] : []));

test("1,000 deltas in 100 ms go out in at most 8 frames that join to the same text", async () => {
  let sent = "";
  await stream((onEvent) => {
    for (let i = 0; i < 1000; i++) {
      onEvent({ type: "text", delta: `${i} ` });
      sent += `${i} `;
      if (i % 10 === 9) jest.advanceTimersByTime(1);
    }
  });
  expect(texts().length).toBeLessThanOrEqual(8);
  expect(texts().join("")).toBe(sent);
  expect(reply).toMatchObject({ text: sent, pending: "" });
});

test("a status sends the pending text first", async () => {
  await stream((onEvent) => {
    onEvent({ type: "text", delta: "Hel" });
    onEvent({ type: "status", text: "rate limited" });
  });
  expect(frames.map((frame) => frame.type)).toEqual(["live.text", "live.status"]);
});

test("Stop sends what was pending before the call ends", async () => {
  const stop = new AbortController();
  const stopped = stream((onEvent) => {
    onEvent({ type: "text", delta: "half an answ" });
    stop.abort();
  }, stop.signal);
  await expect(stopped).rejects.toThrow("stopped");
  expect(texts()).toEqual(["half an answ"]);
});

test("a tab that joins between two flushes ends with the full text exactly once", async () => {
  let joined: { snapshot: string; from: number } | undefined;
  await stream((onEvent) => {
    onEvent({ type: "text", delta: "Hel" });
    jest.advanceTimersByTime(16);
    onEvent({ type: "text", delta: "lo, " });
    // The tab joins: it gets reply.text as its snapshot, then later frames.
    joined = { snapshot: reply.text, from: frames.length };
    onEvent({ type: "text", delta: "world" });
    jest.advanceTimersByTime(16);
  });
  const later = frames.slice(joined!.from).flatMap((frame) => (frame.type === "live.text" ? [frame.delta] : []));
  expect(joined!.snapshot + later.join("")).toBe("Hello, world");
});
