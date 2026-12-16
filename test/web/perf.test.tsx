// The standing performance test (PLAN 4.7): a streamed token in a long thread
// costs the same as in a short one, because only the live reply re-renders.
import { expect, test } from "bun:test";
import { act } from "react";
import "../../src/web/packages/index.ts";
import { Chat } from "../../src/web/packages/chat-view/chat.tsx";
import { definePackage, register, unregister } from "../../src/web/slots.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at, epoch: 0, data, cursor };
}

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

// 1,000 finished question-and-answer pairs, then a reply that is streaming.
function longThread(): StoredEvent[] {
  const events = [event("thread.created", { title: "Long", model: "m", effort: "medium", system: "s" })];
  for (let i = 0; i < 1000; i++) {
    const executionId = `x${i}`;
    events.push(event("msg.user", { text: `Question ${i}`, clientId: `c${i}` }));
    events.push(event("execution.started", { executionId }));
    const content = [{ type: "text", text: `**Answer** ${i}` }];
    events.push(event("msg.assistant", { executionId, model: "m", content, stopReason: "end_turn", usage }));
    events.push(event("execution.ended", { executionId, outcome: "done" }));
  }
  events.push(event("msg.user", { text: "One more", clientId: "last" }));
  events.push(event("execution.started", { executionId: "live" }));
  return events;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

test("100 streamed tokens in a 1,000-pair thread re-render no message row", async () => {
  // Draws nothing; counts how often a user message's row renders.
  let rowRenders = 0;
  const counter = definePackage({
    id: "test-perf-counter",
    slots: { "message.renderer": { type: "msg.user", render: () => { rowRenders += 1; return null; } } },
  });
  register(counter);
  const store = createStore();
  for (const each of longThread()) store.apply({ type: "event", event: each });
  store.apply({ type: "synced", cursor });

  const chat = (
    <StoreContext.Provider value={store}>
      <Chat store={store} thread="t1" autoFocus={false} />
    </StoreContext.Provider>
  );
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(chat));
    // Only the newest 200 events render, 50 of them user messages.
    expect(rowRenders).toBe(50);

    const times: number[] = [];
    for (let i = 0; i < 100; i++) {
      const started = performance.now();
      await act(async () => store.apply({ type: "live.text", thread: "t1", executionId: "live", delta: `word ${i} ` }));
      times.push(performance.now() - started);
    }
    expect(dom.container.textContent).toContain("word 99");
    expect(rowRenders).toBe(50);
    // Loose enough for a loaded machine; a full re-render took 88 to 231 ms.
    expect(median(times)).toBeLessThan(8);
    expect(Math.max(...times)).toBeLessThan(30);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
    unregister(counter.id);
  }
});
