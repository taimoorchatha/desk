// An imported record continued in place (#127): its chat takes the record's
// row, place and children, keeps the Imported mark, draws the record's
// messages above its own, and opening the record opens the chat.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import "../../src/web/packages/index.ts";
import { Chat } from "../../src/web/packages/chat-view/chat.tsx";
import { listedThreads } from "../../src/web/packages/children/tree.ts";
import { Sidebar } from "../../src/web/packages/threads/sidebar.tsx";
import { jumpDone, jumpTo as askJump, useJump, type Jump } from "../../src/web/jump.ts";
import { createStore, OPEN_THREAD, StoreContext, type OpenThread, type Store } from "../../src/web/store.ts";
import { childOf, created, event, find, findAll, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
const opened: OpenThread[] = [];
const onOpen = (e: Event) => opened.push((e as CustomEvent<OpenThread>).detail);
// Jumps live in a module, so one a failed test left waiting is cleared.
const asked: Jump[] = [];
function jumpTo(jump: Jump) {
  asked.push(jump);
  askJump(jump);
}
beforeEach(() => {
  (globalThis as any).location = { hash: "" };
  opened.length = 0;
  globalThis.addEventListener(OPEN_THREAD, onOpen);
});
afterEach(() => {
  for (const jump of asked.splice(0)) jumpDone(jump);
  globalThis.removeEventListener(OPEN_THREAD, onOpen);
  delete (globalThis as any).location;
  globalThis.fetch = realFetch;
});

const imported = (id: string, updatedAt = "2026-08-01T00:00:00Z") => ({ source: "codex", id, batch: "b1", createdAt: updatedAt, updatedAt, format: 1 });
const record = (thread: string, title: string) => created(thread, title, { kind: "imported", provider: "imported", model: "unknown", imported: imported(thread) });
const complete = (thread: string, messages = 2) => event(thread, "import.complete", { messages, hash: "h" });
const parent = (thread: string, of: string) => event(thread, "import.parent", { parent: of });
const message = (i: number, role: string, text: string) => ({ ...event("r1", "import.message", { i, role, text }), id: `m${i}`, cursor: 100 + i });
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
const inPlace = (thread: string, of: string, extra: object = {}) => created(thread, "Fix the flaky test", { continues: { record: of, through: "m1", how: "whole", inPlace: true }, ...extra });

function storeWith(events: ReturnType<typeof event>[]): Store {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  store.apply({ type: "synced", cursor: store.get().cursor });
  return store;
}

// The fake DOM has no layout, so the few calls a jump makes are added here.
const LAYOUT = ["getAttribute", "querySelectorAll", "getBoundingClientRect", "clientHeight", "scrollHeight", "scrollTop"];
function addLayout(proto: any) {
  proto.getAttribute = function (name: string) {
    return this.attributes[name] ?? null;
  };
  proto.querySelectorAll = function (selector: string) {
    const name = selector.match(/^\[([\w-]+)\]$/)![1]!;
    return findAll(this, (node) => node !== this && node.attributes?.[name] !== undefined);
  };
  proto.getBoundingClientRect = () => ({ top: 0 });
  proto.clientHeight = 600;
  proto.scrollHeight = 5000;
  proto.scrollTop = 0;
}

async function render(store: Store, node: React.ReactNode) {
  const dom = installDom();
  const proto = Object.getPrototypeOf(dom.container);
  addLayout(proto);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<StoreContext.Provider value={store}>{node}</StoreContext.Provider>));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  const done = async () => {
    await act(async () => root.unmount());
    for (const name of LAYOUT) delete proto[name];
    dom.uninstall();
  };
  return { dom, text: () => dom.container.textContent as string, done };
}

test("the in-place chat takes its record's row: the record's parent, the record's children and its own", () => {
  const store = storeWith([
    record("r0", "Parent"), complete("r0"),
    record("r1", "Fix the flaky test"), complete("r1"), parent("r1", "r0"),
    record("r2", "Imported child"), complete("r2"), parent("r2", "r1"),
    inPlace("k", "r1"),
    created("kid", "Started by the chat", childOf("k", "model")),
  ]);
  const listed = listedThreads([...store.get().threads.values()]);
  const ids = listed.map((thread) => thread.id).toSorted();
  expect(ids).toEqual(["k", "kid", "r0", "r2"]);
  const parents = Object.fromEntries(listed.map((thread) => [thread.id, thread.parent]));
  expect(parents).toEqual({ r0: undefined, k: "r0", r2: "k", kid: "k" });
  expect(store.get().threads.get("k")!.inPlaceOf).toBe("r1");
});

test("a record an undo hid leaves its in-place chat a row of its own", () => {
  const store = storeWith([record("r1", "Fix the flaky test"), complete("r1"), inPlace("k", "r1"), event("r1", "import.hidden", { batch: "b1", hidden: true })]);
  const listed = listedThreads([...store.get().threads.values()]);
  expect(listed.map((thread) => [thread.id, thread.parent])).toEqual([["k", undefined]]);
});

test("in the list the record's row is the chat's: one link, marked Imported, showing the chat's reply running", async () => {
  globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
  const store = storeWith([record("r1", "Fix the flaky test"), complete("r1"), inPlace("k", "r1"), created("a", "Another chat")]);
  const view = await render(store, <Sidebar store={store} active={null} defaultWorkspace="/w" version="" />);
  const links = () => findAll(view.dom.container, (node) => node.tagName === "a").map((node) => node.attributes.href).filter((href: string) => href.startsWith("#t-"));
  expect(links().toSorted()).toEqual(["#t-a", "#t-k"]);
  expect(findAll(view.dom.container, (node) => String(node.attributes?.class).includes("imported-mark"))).toHaveLength(1);
  await act(async () => store.apply({ type: "event", event: event("k", "execution.started", { executionId: "x" }) }));
  expect(find(view.dom.container, (node) => node.attributes?.class === "running")).toBeDefined();
  await view.done();
});

test("opening a record continued in place opens its chat in the same tab", async () => {
  globalThis.fetch = (async () => Response.json({ messages: [], next: null })) as unknown as typeof fetch;
  const store = storeWith([record("r1", "Fix the flaky test"), complete("r1"), inPlace("k", "r1")]);
  const view = await render(store, <Chat store={store} thread="r1" />);
  expect(opened).toEqual([{ from: "r1", thread: "k", beside: false }]);
  expect(view.text()).not.toContain("Continue this chat");
  await view.done();
});

test("the chat draws its record's newest messages above its own, then a divider, with earlier ones a button away", async () => {
  const urls: string[] = [];
  const pages: Record<string, object> = {
    [`before=${Number.MAX_SAFE_INTEGER}`]: { messages: [message(5, "user", "Why is it flaky?"), message(6, "assistant", "The retry is missing.")], previous: 105 },
    "before=105": { messages: [message(1, "user", "First question")], previous: null },
  };
  globalThis.fetch = (async (url: string) => {
    urls.push(url);
    const query = url.split("&").at(-1)!;
    return Response.json(pages[query] ?? []);
  }) as unknown as typeof fetch;
  const store = storeWith([record("r1", "Fix the flaky test"), complete("r1", 3), inPlace("k", "r1"), event("k", "msg.system", { text: "transcript" }), event("k", "msg.user", { text: "What did we decide?", clientId: "c" })]);
  const view = await render(store, <Chat store={store} thread="k" />);
  const text = view.text();
  expect(text).toContain("Imported from Codex");
  expect(text).toContain("continued here");
  expect(text).not.toContain('Continues "');
  expect(text.indexOf("Why is it flaky?")).toBeLessThan(text.indexOf("The retry is missing."));
  expect(text.indexOf("The retry is missing.")).toBeLessThan(text.indexOf("Continued here in desk"));
  expect(text.indexOf("Continued here in desk")).toBeLessThan(text.indexOf("What did we decide?"));
  expect(text).not.toContain("Continue from here");
  expect(text).not.toContain("transcript");
  const earlier = find(view.dom.container, (node) => node.tagName === "button" && node.textContent === "Show earlier imported messages");
  await act(async () => reactProps(earlier).onClick());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  expect(view.text().indexOf("First question")).toBeLessThan(view.text().indexOf("Why is it flaky?"));
  expect(urls.filter((url) => url.startsWith("/api/imports/records/r1/messages"))).toHaveLength(2);
  await view.done();
});

// Shows whether a jump to the record still waits for a view to take it.
let waiting: Jump | undefined;
function JumpProbe() {
  waiting = useJump("r1");
  return null;
}

const HIT: Jump = { thread: "r1", eventId: "m5", cursor: 105, words: ["flaky"] };

test("a search hit in the record lands when the chat is longer than one window: the window opens from the start", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(url);
    const isAbove = url.includes("before=");
    return Response.json({ messages: isAbove ? [message(5, "user", "Why is it flaky?")] : [], previous: null, next: null });
  }) as unknown as typeof fetch;
  const head = [record("r1", "Fix the flaky test"), complete("r1", 6), inPlace("k", "r1"), event("k", "msg.system", { text: "t" })];
  const turns = Array.from({ length: 250 }, (_, i) => event("k", "msg.user", { text: `turn ${i}`, clientId: `c${i}` }));
  const store = storeWith([...head, ...turns]);
  jumpTo(HIT);
  const view = await render(store, <><Chat store={store} thread="k" /><JumpProbe /></>);
  await settle();
  expect(urls.some((url) => url.includes("/api/imports/records/r1/messages?through=m1&before=106"))).toBe(true);
  expect(view.text()).toContain("Why is it flaky?");
  expect(view.text()).toContain("turn 0");
  expect(view.text()).not.toContain("turn 249");
  expect(waiting).toBeUndefined();
  await view.done();
});

test("a search hit on a record message already drawn is taken", async () => {
  globalThis.fetch = (async () => Response.json({ messages: [message(5, "user", "Why is it flaky?")], previous: null, next: null })) as unknown as typeof fetch;
  const store = storeWith([record("r1", "Fix the flaky test"), complete("r1", 1), inPlace("k", "r1"), event("k", "msg.user", { text: "What did we decide?", clientId: "c" })]);
  const view = await render(store, <><Chat store={store} thread="k" /><JumpProbe /></>);
  expect(view.text()).toContain("Why is it flaky?");
  await act(async () => jumpTo(HIT));
  await settle();
  expect(waiting).toBeUndefined();
  await view.done();
});

test("a slow first page doesn't replace the page a jump loaded", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  globalThis.fetch = (async (url: string) => {
    if (url.includes(`before=${Number.MAX_SAFE_INTEGER}`)) {
      await held;
      return Response.json({ messages: [message(9, "assistant", "The newest page")], previous: 109 });
    }
    const isAbove = url.includes("before=");
    return Response.json({ messages: isAbove ? [message(5, "user", "Why is it flaky?")] : [], previous: null, next: null });
  }) as unknown as typeof fetch;
  const store = storeWith([record("r1", "Fix the flaky test"), complete("r1", 10), inPlace("k", "r1"), event("k", "msg.user", { text: "What did we decide?", clientId: "c" })]);
  const view = await render(store, <Chat store={store} thread="k" />);
  await act(async () => jumpTo(HIT));
  await settle();
  expect(view.text()).toContain("Why is it flaky?");
  release();
  await settle();
  expect(view.text()).toContain("Why is it flaky?");
  expect(view.text()).not.toContain("The newest page");
  await view.done();
});

test("a double click on Show earlier imported messages adds the page once", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(url);
    const isEarlier = url.endsWith("before=105");
    if (isEarlier) return Response.json({ messages: [message(1, "user", "First question")], previous: null });
    return Response.json({ messages: [message(5, "user", "Why is it flaky?")], previous: 105 });
  }) as unknown as typeof fetch;
  const store = storeWith([record("r1", "Fix the flaky test"), complete("r1", 2), inPlace("k", "r1"), event("k", "msg.user", { text: "What did we decide?", clientId: "c" })]);
  const view = await render(store, <Chat store={store} thread="k" />);
  const earlier = find(view.dom.container, (node) => node.tagName === "button" && node.textContent === "Show earlier imported messages");
  await act(async () => {
    reactProps(earlier).onClick();
    reactProps(earlier).onClick();
  });
  await settle();
  expect(view.text().split("First question")).toHaveLength(2);
  expect(urls.filter((url) => url.endsWith("before=105"))).toHaveLength(1);
  await view.done();
});

test("messages a later import added come below the divider, marked as unseen by this chat", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(url);
    return Response.json({ messages: [message(1, "user", "Why is it flaky?"), message(2, "assistant", "Added by a later import")], previous: null, through: 101 });
  }) as unknown as typeof fetch;
  const store = storeWith([record("r1", "Fix the flaky test"), complete("r1", 2), inPlace("k", "r1"), event("k", "msg.user", { text: "What did we decide?", clientId: "c" })]);
  const view = await render(store, <Chat store={store} thread="k" />);
  const text = view.text();
  expect(urls.some((url) => url.startsWith("/api/imports/records/r1/messages?through=m1&"))).toBe(true);
  expect(text.indexOf("Why is it flaky?")).toBeLessThan(text.indexOf("Continued here in desk"));
  expect(text.indexOf("Continued here in desk")).toBeLessThan(text.indexOf("it hasn't seen these"));
  expect(text.indexOf("it hasn't seen these")).toBeLessThan(text.indexOf("Added by a later import"));
  expect(text.indexOf("Added by a later import")).toBeLessThan(text.indexOf("What did we decide?"));
  await view.done();
});

test("a chat the in-place chat started shows ↳ finished on the top row while its record's family is folded", async () => {
  globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
  const store = storeWith([
    record("r0", "Parent record"), complete("r0"),
    record("r1", "Fix the flaky test"), complete("r1"), parent("r1", "r0"),
    inPlace("k", "r1"),
    created("kid", "Started by the chat", childOf("k", "model")),
    event("k", "child.triaged", { child: "kid", task: "t", choice: "notify", by: "worker" }),
  ]);
  const view = await render(store, <Sidebar store={store} active={null} defaultWorkspace="/w" version="" />);
  expect(view.text()).not.toContain("Fix the flaky test");
  const mark = find(view.dom.container, (node) => node.attributes?.class === "child-finished");
  expect(mark.attributes.href).toBe("#t-k");
  await view.done();
});

test("a page with no messages draws nothing and breaks nothing", async () => {
  globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
  const store = storeWith([record("r1", "Fix the flaky test"), complete("r1", 1), inPlace("k", "r1"), event("k", "msg.user", { text: "What did we decide?", clientId: "c" })]);
  const view = await render(store, <Chat store={store} thread="k" />);
  expect(view.text()).toContain("What did we decide?");
  expect(view.text()).not.toContain("failed");
  expect(view.text()).not.toContain("Continued here in desk");
  await view.done();
});

test("a hit on a record message loaded while the chat showed only its newest rows is marked once the start is drawn", async () => {
  globalThis.fetch = (async () => Response.json({ messages: [message(5, "user", "Why is it flaky?")], previous: null, through: 105 })) as unknown as typeof fetch;
  const head = [record("r1", "Fix the flaky test"), complete("r1", 1), inPlace("k", "r1"), event("k", "msg.system", { text: "t" })];
  const turns = Array.from({ length: 250 }, (_, i) => event("k", "msg.user", { text: `turn ${i}`, clientId: `c${i}` }));
  const store = storeWith([...head, ...turns]);
  const view = await render(store, <><Chat store={store} thread="k" /><JumpProbe /></>);
  expect(view.text()).not.toContain("Why is it flaky?");
  await act(async () => jumpTo(HIT));
  await settle();
  const row = find(view.dom.container, (node) => node.attributes?.["data-event"] === "m5");
  expect(row.attributes["data-search-hit"]).toBe("");
  expect(waiting).toBeUndefined();
  await view.done();
});
