// Stop in a chat with chats running under it offers to stop them too.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { Composer } from "../../src/web/packages/chat-view/composer.tsx";
import { descendantsOf } from "../../src/web/packages/children/tree.ts";
import { createStore, StoreContext } from "../../src/web/store.ts";
import { childOf, created, event, find, findAll, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
let posted: { url: string; body: any }[] = [];
let dom: ReturnType<typeof installDom>;
let root: any;
beforeEach(() => {
  posted = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    posted.push({ url, body: JSON.parse(String(init?.body)) });
    return Response.json({ stopped: true });
  }) as typeof fetch;
});
afterEach(async () => {
  await act(async () => root?.unmount());
  dom?.uninstall();
  globalThis.fetch = realFetch;
});

const running = (thread: string) => event(thread, "execution.started", { executionId: `x-${thread}` });
const grandchild = (id: string, parent: string) => created(id, id, { parent: { thread: parent, by: "model", depth: 2 } });

async function mount(events: StoredEvent[]) {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  store.apply({ type: "synced", cursor: store.get().cursor });
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  const composer = <Composer store={store} thread="a" running={true} events={[]} autoFocus={false} />;
  await act(async () => root.render(<StoreContext.Provider value={store}>{composer}</StoreContext.Provider>));
  return store;
}
const button = (label: string) => find(dom.container, (node) => node.tagName === "button" && node.textContent === label);
const click = (label: string) => act(async () => reactProps(button(label)).onClick());

test("with no chat running under it, Stop stops at once", async () => {
  await mount([created("a", "Parent"), running("a"), created("b", "Idle child", childOf("a"))]);
  await click("Stop");
  expect(posted).toEqual([{ url: "/api/threads/a/stop", body: {} }]);
});

test("with chats running under it, Stop opens a menu: this chat first, or this chat and its running chats", async () => {
  await mount([
    created("a", "Parent"), running("a"),
    created("b", "Child", childOf("a")), running("b"),
    grandchild("c", "b"), running("c"),
    created("d", "Idle", childOf("a")),
  ]);
  await click("Stop");
  expect(posted).toEqual([]);
  const items = findAll(dom.container, (node) => node.attributes?.role === "menuitem").map((node) => node.textContent);
  expect(items).toEqual(["Stop this chat", "Stop this chat and its 2 running chats"]);

  await click("Stop this chat and its 2 running chats");
  expect(posted).toEqual([{ url: "/api/threads/a/stop", body: { children: true } }]);
  expect(button("Stop this chat")).toBeUndefined();

  await click("Stop");
  await click("Stop this chat");
  expect(posted[1]).toEqual({ url: "/api/threads/a/stop", body: {} });
});

test("below a chat are its children's branches, as the server counts them, but not its own branches", async () => {
  const store = createStore();
  const events = [
    created("a", "Parent"),
    created("a2", "Branch of parent", { branch: { chat: "a", from: "a", after: null } }),
    created("b", "Child", childOf("a")),
    created("b2", "Branch of child", { branch: { chat: "b", from: "b", after: null } }),
    grandchild("c", "b"),
  ];
  for (const each of events) store.apply({ type: "event", event: each });
  expect(descendantsOf(store.get().threads.values(), "a").map((each) => each.id).sort()).toEqual(["b", "b2", "c"]);
});
