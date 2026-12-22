// Imported: records stay out of the main thread list, one row at its foot
// counts them live, and the #imported page lists them with a source filter
// and a search box, titles drawn as text.
import { afterEach, expect, jest, test } from "bun:test";
import { act } from "react";
import "../../src/web/packages/index.ts";
import { countRecords, ImportedPage, nest } from "../../src/web/packages/import/imported.tsx";
import { Sidebar } from "../../src/web/packages/threads/sidebar.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { created, event, find, findAll, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const record = (thread: string, title: string, batch = "b1") => created(thread, title, { kind: "imported", provider: "imported", imported: { source: "codex", id: thread, batch, format: 1 } });
const complete = (thread: string) => event(thread, "import.complete", { messages: 2, hash: "h" });

function storeWith(events: ReturnType<typeof event>[]): Store {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  store.apply({ type: "synced", cursor: store.get().cursor });
  return store;
}

async function mount(store: Store, element: React.ReactElement) {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<StoreContext.Provider value={store}>{element}</StoreContext.Provider>));
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { dom, done };
}

test("the store keeps a record's kind", () => {
  const store = storeWith([record("r1", "Old chat")]);
  expect(store.get().threads.get("r1")?.kind).toBe("imported");
});

test("records leave the main list for one Imported row, counted live", async () => {
  globalThis.fetch = (async () => Response.json({})) as any;
  // r3 is unfinished, so it isn't counted until its import.complete lands.
  const store = storeWith([created("a", "My chat"), record("r1", "Old one"), complete("r1"), record("r2", "Old two", "b2"), complete("r2"), record("r3", "Half")]);
  const { dom, done } = await mount(store, <Sidebar store={store} active={null} defaultWorkspace="/w" version="" />);
  const links = () => findAll(dom.container, (node) => node.tagName === "a").map((node) => node.attributes.href);
  expect(links()).toContain("#t-a");
  expect(links()).not.toContain("#t-r1");
  const row = () => find(dom.container, (node) => node.attributes?.href === "#imported");
  expect(row().textContent).toBe("Imported (2)");
  await act(async () => store.apply({ type: "event", event: event("r2", "import.hidden", { batch: "b2", hidden: true }) }));
  expect(row().textContent).toBe("Imported (1)");
  await done();
});

test("with nothing imported there is no row", async () => {
  globalThis.fetch = (async () => Response.json({})) as any;
  const store = storeWith([created("a", "My chat")]);
  const { dom, done } = await mount(store, <Sidebar store={store} active={null} defaultWorkspace="/w" version="" />);
  expect(find(dom.container, (node) => node.attributes?.href === "#imported")).toBeUndefined();
  await done();
});

test("an archived or hidden record isn't counted", () => {
  const store = storeWith([record("r1", "a"), complete("r1"), event("r1", "thread.archived", { archived: true }), record("r2", "b"), complete("r2"), event("r2", "import.hidden", { batch: "b1", hidden: true }), event("r2", "import.hidden", { batch: "b1", hidden: false })]);
  expect(countRecords(store.get())).toBe(1);
});

const view = (thread: string, title: string, extra: object = {}) => ({ thread, title, source: "codex", id: thread, batch: "b1", model: "m", updatedAt: "2026-08-12T10:00:00Z", importedAt: "2026-12-18T10:00:00.000Z", messages: 214, hidden: false, archived: false, ...extra });

test("the list page shows records newest first, filters them, and draws titles as text", async () => {
  const records = [view("r1", "Fix the <b>flaky</b> test"), view("r2", "Billing retries", { source: "work-harness" }), view("r3", "Gone", { hidden: true }), view("r4", "Old", { archived: true })];
  globalThis.fetch = (async (url: string) => {
    if (url === "/api/imports/records") return Response.json({ records });
    return new Response("no", { status: 404 });
  }) as any;
  const store = storeWith([]);
  const { dom, done } = await mount(store, <ImportedPage />);
  const text = () => dom.container.textContent as string;
  expect(text()).toContain("Fix the <b>flaky</b> test");
  expect(findAll(dom.container, (node) => node.tagName === "b")).toHaveLength(0);
  expect(text()).toContain("Codex · Aug 12, 2026 · 214 messages");
  expect(text()).toContain("work-harness · Aug 12, 2026");
  expect(text()).not.toContain("Gone");
  expect(text()).toContain("Archived (1)");
  expect(find(dom.container, (node) => node.attributes?.href === "#t-r1")).toBeDefined();

  const select = find(dom.container, (node) => node.tagName === "select");
  await act(async () => reactProps(select).onChange({ target: { value: "work-harness" } }));
  expect(text()).not.toContain("flaky");
  await act(async () => reactProps(select).onChange({ target: { value: "" } }));
  const search = find(dom.container, (node) => node.tagName === "input");
  await act(async () => reactProps(search).onChange({ target: { value: "BILLING" } }));
  expect(text()).toContain("Billing retries");
  expect(text()).not.toContain("flaky");
  await done();
});

test("children nest under their parent; a missing parent or a loop leaves them at the top", async () => {
  const records = [
    view("p", "Workstream"), view("c1", "Helper one", { parent: "p" }), view("c2", "Helper two", { parent: "p" }), view("g", "Grandchild", { parent: "c1" }),
    view("lost", "Parent not here", { parent: "nowhere" }), view("x", "Loop x", { parent: "y" }), view("y", "Loop y", { parent: "x" }),
  ];
  const nested = nest(records);
  expect(nested.top.map((record) => record.thread)).toEqual(["p", "lost", "x"]);
  expect(nested.under.get("p")!.map((record) => record.thread)).toEqual(["c1", "c2"]);
  globalThis.fetch = (async (url: string) => {
    if (url === "/api/imports/records") return Response.json({ records });
    return new Response("no", { status: 404 });
  }) as any;
  const { dom, done } = await mount(storeWith([]), <ImportedPage />);
  const linksIn = (node: any) => findAll(node, (each) => each.tagName === "a").map((each) => each.attributes.href).filter((href: string) => href.startsWith("#t-"));
  const buttonNamed = (label: string) => find(dom.container, (node) => node.tagName === "button" && (node.attributes?.["aria-label"] === label || node.textContent === label));
  // Parents start folded, with how many chats sit under them.
  expect(linksIn(dom.container)).toEqual(["#t-p", "#t-lost", "#t-x"]);
  expect(dom.container.textContent).toContain("3 chats inside");
  await act(async () => reactProps(buttonNamed("Unfold 3 chats inside Workstream")).onClick({}));
  expect(linksIn(dom.container)).toEqual(["#t-p", "#t-c1", "#t-c2", "#t-lost", "#t-x"]);
  expect(buttonNamed("Fold 3 chats inside Workstream").attributes["aria-expanded"]).toBe("true");
  await act(async () => reactProps(buttonNamed("Unfold all")).onClick({}));
  const lists = findAll(dom.container, (node) => node.tagName === "ul" && String(node.attributes?.class).includes("imported-children"));
  expect(linksIn(lists[0])).toEqual(["#t-c1", "#t-g", "#t-c2"]);
  // Each record shows once, x's loop included.
  expect(linksIn(dom.container).sort()).toEqual(["#t-c1", "#t-c2", "#t-g", "#t-lost", "#t-p", "#t-x", "#t-y"]);
  await act(async () => reactProps(buttonNamed("Fold all")).onClick({}));
  expect(linksIn(dom.container)).toEqual(["#t-p", "#t-lost", "#t-x"]);
  await done();
});

test("while an import finishes chats, the list page reads the list at most every few seconds, then once more", async () => {
  let reads = 0;
  globalThis.fetch = (async (url: string) => {
    if (url !== "/api/imports/records") return new Response("no", { status: 404 });
    reads++;
    return Response.json({ records: [view("r1", "Chat " + reads)] });
  }) as any;
  jest.useFakeTimers();
  try {
    const store = storeWith([]);
    const { dom, done } = await mount(store, <ImportedPage />);
    expect(reads).toBe(1);
    // 100 chats finish, one live frame apart.
    for (let n = 0; n < 100; n++) {
      await act(async () => {
        store.apply({ type: "event", event: record(`n${n}`, `New ${n}`) });
        store.apply({ type: "event", event: complete(`n${n}`) });
      });
    }
    expect(reads).toBe(1);
    await act(async () => jest.advanceTimersByTime(2_000));
    expect(reads).toBe(2);
    await act(async () => jest.advanceTimersByTime(10_000));
    expect(reads).toBe(2);
    expect(dom.container.textContent).toContain("Chat 2");
    await done();
  } finally {
    jest.useRealTimers();
  }
});
