// An import brings thousands of records into the thread list, and an event in
// another chat must not cost every one of their rows a render.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import "../../src/web/packages/index.ts";
import { buildTree } from "../../src/web/packages/children/tree.ts";
import { Sidebar } from "../../src/web/packages/threads/sidebar.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import type { ThreadSummary } from "../../src/types.ts";
import { created, event } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

const RECORDS = 2300;
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// The milliseconds an event in a chat of the owner's own takes to show, beside RECORDS records.
async function msPerEvent(parentOf: (i: number) => string | undefined): Promise<number> {
  const store = createStore();
  const apply = (each: ReturnType<typeof event>) => store.apply({ type: "event", event: each });
  apply(created("chat", "My chat"));
  for (let i = 0; i < RECORDS; i++) {
    const imported = { source: "codex", id: `c${i}`, batch: "b1", updatedAt: new Date(1.7e12 + i * 1000).toISOString(), format: 1 };
    apply(created(`r${i}`, `Record ${i}`, { kind: "imported", provider: "imported", imported }));
    apply(event(`r${i}`, "import.complete", { messages: 2, hash: "h" }));
    const parent = parentOf(i);
    if (parent) apply(event(`r${i}`, "import.parent", { parent }));
  }
  store.apply({ type: "synced", cursor: store.get().cursor });
  globalThis.fetch = (async () => Response.json({})) as any;
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<StoreContext.Provider value={store}><Sidebar store={store} active={null} defaultWorkspace="/w" version="" /></StoreContext.Provider>));
  const times: number[] = [];
  for (let k = 0; k < 5; k++) {
    const started = performance.now();
    await act(async () => apply(event("chat", "msg.user", { text: `hi ${k}`, clientId: `k${k}` })));
    times.push(performance.now() - started);
  }
  await act(async () => root.unmount());
  dom.uninstall();
  console.log("ms per event:", times.map((time) => time.toFixed(1)).join(" "));
  return Math.min(...times);
}

test("an event in another chat stays fast beside thousands of top-level records", async () => {
  expect(await msPerEvent(() => undefined)).toBeLessThan(150);
});

test("an event in another chat stays fast beside thousands of records folded under one", async () => {
  expect(await msPerEvent((i) => (i === 0 ? undefined : "c0"))).toBeLessThan(150);
});

test("building the tree with thousands of chats under one parent takes far less than redrawing", () => {
  const parent = { id: "p", chat: "p", title: "P", updatedAt: "1" } as ThreadSummary;
  const children = Array.from({ length: 20_000 }, (_, i) => ({ id: `c${i}`, chat: `c${i}`, title: "C", updatedAt: "1", parent: "p" }) as ThreadSummary);
  const started = performance.now();
  const tree = buildTree([parent, ...children]);
  const ms = performance.now() - started;
  expect(tree.under.get("p")).toHaveLength(20_000);
  expect(ms).toBeLessThan(100);
});
