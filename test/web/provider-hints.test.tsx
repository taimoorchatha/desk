// What a chat says about its provider: a tool call a model wrote as text gets a
// hint, and a chat whose provider is gone says so and takes no message.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import "../../src/web/packages/index.ts";
import { refreshProviders } from "../../src/web/models.ts";
import { Chat } from "../../src/web/packages/chat-view/chat.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";
import { emptyModelLists } from "./models-kit.ts";

const realFetch = globalThis.fetch;
afterEach(async () => {
  await emptyModelLists();
  globalThis.fetch = realFetch;
});

let cursor = 0;
function event(type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(1_765_000_000_000 + cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at, epoch: 0, data, cursor };
}

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const asText = "<tool_call>{\"name\": \"read_file\", \"arguments\": {\"path\": \"README.md\"}}</tool_call>";
const textReply = (text: string, extra: object[] = []) => ({
  executionId: "x", provider: "ollama", model: "m", stopReason: "end_turn", usage,
  content: [{ type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }, ...extra],
});

// Renders one chat on `provider` and returns its text and whether it has a message box.
async function show(provider: string | undefined, replies: object[], endpoints: object[] = []) {
  globalThis.fetch = (async (path: string) => Response.json(path === "/api/providers" ? { presets: [{ kind: "openai", name: "OpenAI" }], endpoints } : [])) as any;
  await refreshProviders();
  const store = createStore();
  const created = { title: "T", model: "m", effort: "high", system: "s", workspace: "/w", ...(provider ? { provider } : {}) };
  store.apply({ type: "event", event: event("thread.created", created) });
  store.apply({ type: "event", event: event("msg.user", { text: "hi", clientId: "c1" }) });
  for (const reply of replies) store.apply({ type: "event", event: event("msg.assistant", reply) });
  store.apply({ type: "synced", cursor });
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<StoreContext.Provider value={store}><Chat store={store} thread="t1" autoFocus={false} /></StoreContext.Provider>));
    const text = dom.container.textContent as string;
    const hasBox = hasTag(dom.container, "textarea");
    await act(async () => root.unmount());
    return { text, hasBox };
  } finally {
    dom.uninstall();
  }
}

function hasTag(node: any, tag: string): boolean {
  return node.tagName === tag || (node.childNodes ?? []).some((child: any) => hasTag(child, tag));
}

const HINT = "This model wrote a tool call as text instead of calling the tool. It may be weak at tools.";

test("a reply that is only a tool call written as text shows it as text, with the hint", async () => {
  const { text } = await show("ollama", [textReply(asText)], [{ id: "ollama", name: "Ollama" }]);
  expect(text).toContain("read_file");
  expect(text).toContain(HINT);
});

test("a reply with a real call, or plain words, has no hint", async () => {
  const call = { type: "function_call", id: "fc1", call_id: "c1", name: "read_file", arguments: "{}" };
  const withCall = await show("ollama", [textReply(asText, [call])], [{ id: "ollama", name: "Ollama" }]);
  expect(withCall.text).not.toContain(HINT);
  expect((await show("ollama", [textReply("All done.")], [{ id: "ollama", name: "Ollama" }])).text).not.toContain(HINT);
});

test("a chat whose provider was removed says so, names it, and has no message box", async () => {
  const gone = await show("openai", [textReply("Earlier answer.")], []);
  expect(gone.text).toContain("Earlier answer.");
  expect(gone.text).toContain("This chat's provider, OpenAI, isn't set up");
  expect(gone.hasBox).toBe(false);
});

test("a chat whose provider is set up, and a Claude chat, keep their message box", async () => {
  expect((await show("openai", [], [{ id: "openai", name: "OpenAI" }])).hasBox).toBe(true);
  expect((await show(undefined, [], [])).hasBox).toBe(true);
});
