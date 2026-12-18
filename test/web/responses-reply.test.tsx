import { expect, test } from "bun:test";
import { act } from "react";
import "../../src/web/packages/index.ts";
import { Chat } from "../../src/web/packages/chat-view/chat.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(1_765_000_000_000 + cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at, epoch: 0, data, cursor };
}

const content = [
  { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Weighing it." }] },
  { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "Hello from GPT.", annotations: [] }] },
];

test("a Responses reply shows its text and offers its thinking", async () => {
  const store = createStore();
  store.apply({ type: "event", event: event("thread.created", { title: "T", model: "gpt", effort: "medium", system: "s", workspace: "/w" }) });
  store.apply({ type: "event", event: event("msg.user", { text: "hi", clientId: "c1" }) });
  store.apply({ type: "event", event: event("msg.assistant", { executionId: "x", provider: "openai", model: "gpt", content, stopReason: "end_turn", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }) });
  store.apply({ type: "synced", cursor });
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    const chat = <Chat store={store} thread="t1" autoFocus={false} />;
    await act(async () => root.render(<StoreContext.Provider value={store}>{chat}</StoreContext.Provider>));

    expect(dom.container.textContent).toContain("Hello from GPT.");
    expect(dom.container.textContent).toContain("Show thinking");
    expect(dom.container.textContent).not.toContain("Weighing it.");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});
