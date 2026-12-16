// While the model thinks, before its first word or between steps, the chat
// says so and how long it has been.
import { expect, test } from "bun:test";
import { act } from "react";
import "../../src/web/packages/index.ts";
import { Chat } from "../../src/web/packages/chat-view/chat.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(type: string, data: unknown, ms = Date.now()): StoredEvent {
  cursor += 1;
  const at = `${String(ms).padStart(13, "0")}-${String(cursor).padStart(6, "0")}`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at, epoch: 0, data, cursor };
}

test("the thinking line shows after Send, hides while a step runs, and goes at the first text delta", async () => {
  const store = createStore();
  store.apply({ type: "event", event: event("thread.created", { title: "T", model: "m", effort: "medium", system: "s" }) });
  store.apply({ type: "event", event: event("msg.user", { text: "Hi", clientId: "c1" }) });
  store.apply({ type: "synced", cursor });
  const apply = (type: string, data: unknown, ms?: number) => act(async () => store.apply({ type: "event", event: event(type, data, ms) }));

  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    const chat = (
      <StoreContext.Provider value={store}>
        <Chat store={store} thread="t1" autoFocus={false} />
      </StoreContext.Provider>
    );
    await act(async () => root.render(chat));
    expect(dom.container.textContent).not.toContain("Thinking");

    // The reply started 12 s ago, as the owner pressed Send.
    await apply("execution.started", { executionId: "x1" }, Date.now() - 12_000);
    expect(dom.container.textContent).toContain("Thinking… 12s");

    const call = { type: "tool_use", id: "k", name: "read_file", input: {} };
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
    await apply("msg.assistant", { executionId: "x1", model: "m", content: [call], stopReason: "tool_use", usage });
    await apply("tool.started", { executionId: "x1", callId: "k", name: "read_file", input: {}, title: "read a", kind: "read" });
    expect(dom.container.textContent).not.toContain("Thinking");
    await apply("tool.ended", { executionId: "x1", callId: "k", status: "completed", output: "a", ms: 1 });
    expect(dom.container.textContent).toContain("Thinking…");

    await act(async () => store.apply({ type: "live.text", thread: "t1", executionId: "x1", delta: "Hello" }));
    expect(dom.container.textContent).not.toContain("Thinking");
    expect(dom.container.textContent).toContain("Hello");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

test("a package's event with no data during a reply leaves the thinking line alone", async () => {
  const store = createStore();
  store.apply({ type: "event", event: event("thread.created", { title: "T", model: "m", effort: "medium", system: "s" }) });
  store.apply({ type: "event", event: event("execution.started", { executionId: "x1" }) });
  store.apply({ type: "event", event: event("test.bare", null) });
  store.apply({ type: "synced", cursor });
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<StoreContext.Provider value={store}><Chat store={store} thread="t1" autoFocus={false} /></StoreContext.Provider>));
    expect(dom.container.textContent).toContain("Thinking… 0s");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

// A failed stream is retried: stream.ts empties the live text, then says why it waits.
test("a retry's status shows in place of the thinking line", async () => {
  const store = createStore();
  store.apply({ type: "event", event: event("thread.created", { title: "T", model: "m", effort: "medium", system: "s" }) });
  store.apply({ type: "event", event: event("execution.started", { executionId: "x1" }) });
  store.apply({ type: "synced", cursor });
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<StoreContext.Provider value={store}><Chat store={store} thread="t1" autoFocus={false} /></StoreContext.Provider>));
    await act(async () => store.apply({ type: "live.text", thread: "t1", executionId: "x1", delta: "Half an ans" }));
    await act(async () => store.apply({ type: "live.snapshot", thread: "t1", executionId: "x1", text: "" }));
    await act(async () => store.apply({ type: "live.status", thread: "t1", executionId: "x1", text: "overloaded; retrying in 15s (1 of 3)" }));
    expect(dom.container.textContent).toContain("overloaded; retrying in 15s (1 of 3)");
    expect(dom.container.textContent).not.toContain("Thinking");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});
