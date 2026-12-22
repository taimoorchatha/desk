// Imported records mix into the thread list (docs/spec/import.md, decisions
// 9 and 12): marked Imported, sorted by their chat's own activity, nested as
// their source had them, and out of sight until finished or while undone.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import "../../src/web/packages/index.ts";
import { listedThreads } from "../../src/web/packages/children/tree.ts";
import { Sidebar } from "../../src/web/packages/threads/sidebar.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { created, event, find, findAll, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const record = (thread: string, title: string, updatedAt?: string, batch = "b1") =>
  created(thread, title, { kind: "imported", provider: "imported", imported: { source: "codex", id: thread, batch, updatedAt, format: 1 } });
const complete = (thread: string, updatedAt?: string) => event(thread, "import.complete", { messages: 2, hash: "h", updatedAt });
const parent = (thread: string, of?: string) => event(thread, "import.parent", of === undefined ? {} : { parent: of });

function storeWith(events: ReturnType<typeof event>[]): Store {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  store.apply({ type: "synced", cursor: store.get().cursor });
  return store;
}

async function mount(store: Store) {
  globalThis.fetch = (async () => Response.json({})) as any;
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<StoreContext.Provider value={store}><Sidebar store={store} active={null} defaultWorkspace="/w" version="" /></StoreContext.Provider>));
  const links = () => findAll(dom.container, (node) => node.tagName === "a").map((node) => node.attributes.href).filter((href) => href.startsWith("#t-"));
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { dom, links, done };
}

test("a record sorts by its chat's activity: the newest import.complete's time, not the import's", () => {
  const store = storeWith([record("r1", "Old", "2026-08-01T10:00:00Z"), complete("r1"), event("r1", "thread.renamed", { title: "Renamed" })]);
  const at = () => store.get().threads.get("r1")!.updatedAt;
  expect(at()).toBe(`${Date.parse("2026-08-01T10:00:00Z")}-000000`);
  expect(store.get().threads.get("r1")!.title).toBe("Renamed");
  store.apply({ type: "event", event: complete("r1", "2026-12-20T09:00:00Z") });
  expect(at()).toBe(`${Date.parse("2026-12-20T09:00:00Z")}-000000`);
  // An older time, as a file exported before can carry, never moves it back.
  store.apply({ type: "event", event: complete("r1", "2026-09-01T00:00:00Z") });
  expect(at()).toBe(`${Date.parse("2026-12-20T09:00:00Z")}-000000`);
});

test("records show in the list, marked Imported, once finished and while not undone", async () => {
  // r3 is unfinished; r2's batch is undone.
  const store = storeWith([created("a", "My chat"), record("r1", "Old one"), complete("r1"), record("r2", "Old two", undefined, "b2"), complete("r2"), record("r3", "Half")]);
  const { dom, links, done } = await mount(store);
  expect(links().toSorted()).toEqual(["#t-a", "#t-r1", "#t-r2"]);
  const marks = () => findAll(dom.container, (node) => String(node.attributes?.class).includes("imported-mark")).length;
  expect(marks()).toBe(2);
  await act(async () => store.apply({ type: "event", event: event("r2", "import.hidden", { batch: "b2", hidden: true }) }));
  expect(links().toSorted()).toEqual(["#t-a", "#t-r1"]);
  expect(marks()).toBe(1);
  await done();
});

test("records nest under their source's parent, which a later import.parent can move", async () => {
  const store = storeWith([
    record("r0", "Parent", "2026-08-01T00:00:00Z"), complete("r0"),
    record("r1", "Child", "2026-08-03T00:00:00Z"), complete("r1"), parent("r1", "r0"),
    record("r2", "Orphan", "2026-08-02T00:00:00Z"), complete("r2"), parent("r2", "gone"),
  ]);
  const { dom, links, done } = await mount(store);
  // r1 sits folded under r0; r2's parent isn't here, so it is at the top.
  expect(links()).toEqual(["#t-r2", "#t-r0"]);
  const unfold = find(dom.container, (node) => node.tagName === "button" && node.attributes?.["aria-expanded"] === "false" && node.textContent.includes("1 chat"));
  await act(async () => reactProps(unfold).onClick());
  expect(links()).toEqual(["#t-r2", "#t-r0", "#t-r1"]);
  await act(async () => store.apply({ type: "event", event: parent("r1") }));
  expect(links()).toEqual(["#t-r1", "#t-r2", "#t-r0"]);
  await done();
});

test("a loop of parents is cut where it closes, so every record in it still shows", () => {
  const store = storeWith([record("r1", "a"), complete("r1"), parent("r1", "r2"), record("r2", "b"), complete("r2"), parent("r2", "r1")]);
  const listed = listedThreads([...store.get().threads.values()]);
  const parents = Object.fromEntries(listed.map((thread) => [thread.id, thread.parent]));
  expect(parents).toEqual({ r1: "r2", r2: undefined });
});

test("a chat imported again after it changed is a new record; children hang under the more recently active one", () => {
  const first = [record("r1", "First", "2026-08-01T00:00:00Z"), complete("r1")];
  const again = created("r1b", "Changed", { kind: "imported", provider: "imported", imported: { source: "codex", id: "r1", batch: "b2", updatedAt: "2026-09-01T00:00:00Z", format: 1 } });
  const store = storeWith([...first, again, complete("r1b"), record("c", "Child"), complete("c"), parent("c", "r1")]);
  const listed = listedThreads([...store.get().threads.values()]);
  expect(listed.find((thread) => thread.id === "c")?.parent).toBe("r1b");
});
