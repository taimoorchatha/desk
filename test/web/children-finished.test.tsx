// When a chat under another finishes with nobody waiting: the triage's line,
// "↳ finished" until the parent is opened, the parent's choice of what
// happens, and the browser notification the owner can turn on.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StoredEvent } from "../../src/types.ts";
import { FinishedMark, SeenWhenOpen, TriagedLine } from "../../src/web/packages/children/finished.tsx";
import { ChildHeader } from "../../src/web/packages/children/header.tsx";
import { FinishNotifier, NotifySwitch } from "../../src/web/packages/children/notify.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import { childOf, created, event, find, findAll, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

const saved = new Map<string, string>();
const realFetch = globalThis.fetch;
let posted: { url: string; body: any }[] = [];
let shown: string[] = [];
let tags: (string | undefined)[] = [];
let permission = "default";
let asked = 0;
let dom: ReturnType<typeof installDom> | undefined;
let root: any;

beforeEach(() => {
  saved.clear();
  posted = [];
  shown = [];
  tags = [];
  permission = "default";
  asked = 0;
  (globalThis as any).localStorage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  };
  (globalThis as any).Notification = class {
    static get permission() {
      return permission;
    }
    static async requestPermission() {
      asked += 1;
      return permission;
    }
    constructor(title: string, options?: { tag?: string }) {
      shown.push(title);
      tags.push(options?.tag);
    }
  };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    posted.push({ url, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true });
  }) as typeof fetch;
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  dom?.uninstall();
  dom = undefined;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).Notification;
  globalThis.fetch = realFetch;
});

function storeWith(events: StoredEvent[]) {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  store.apply({ type: "synced", cursor: store.get().cursor });
  return store;
}
type Store = ReturnType<typeof storeWith>;
const triaged = (parent: string, child: string, extra: object) => event(parent, "child.triaged", { child, task: "t1", by: "worker", ...extra });

async function mount(store: Store, node: React.ReactNode) {
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () => root.render(<StoreContext.Provider value={store}>{node}</StoreContext.Provider>));
}
const draw = (store: Store, node: React.ReactNode) => renderToStaticMarkup(<StoreContext.Provider value={store}>{node}</StoreContext.Provider>);

test("the triage's line says what was chosen and why, or that it failed", () => {
  const store = storeWith([created("a", "Parent"), created("b", "Fix the test", childOf("a", "model"))]);
  const line = (data: object) => {
    const each = triaged("a", "b", data);
    return draw(store, <TriagedLine event={each} events={[each]} store={store} />);
  };
  expect(line({ choice: "note", failed: "timed out" })).toContain("&quot;Fix the test&quot; finished (triage failed: timed out)");
  expect(line({ choice: "notify", reason: "<b>tests pass</b>" })).toContain("the worker chose notify you. &lt;b&gt;tests pass&lt;/b&gt;");
  expect(line({ choice: "notify", downgraded: "background use is off" })).toContain("(not continued: background use is off)");
  expect(line({ choice: "continue", by: "setting" })).toContain("this chat&#x27;s setting says continue this chat");
});

test("a notify shows ↳ finished on the family's top row, linked to the chat it belongs to, until that chat is opened", async () => {
  const store = storeWith([
    created("m1", "Top"),
    created("m2", "Middle", childOf("m1", "model")),
    created("m3", "Leaf", { parent: { thread: "m2", by: "model", depth: 2 } }),
    triaged("m2", "m3", { choice: "notify", reason: "done" }),
    triaged("m1", "m2", { choice: "note" }),
  ]);
  expect(draw(store, <FinishedMark thread="m1" />)).toBe('<a class="child-finished" href="#t-m2" title="A chat under this one finished">↳ finished</a>');
  expect(draw(store, <FinishedMark thread="m2" />)).toBe("");

  await mount(store, <><FinishedMark thread="m1" /><SeenWhenOpen thread="m2" /></>);
  expect(dom!.container.textContent).toBe("");
  expect(JSON.parse(saved.get("desk.children.seen")!).m2).toBeGreaterThan(0);

  // A newer notice, in the top chat itself, shows again.
  await act(async () => store.apply({ type: "event", event: triaged("m1", "m2", { choice: "notify" }) }));
  expect(find(dom!.container, (node) => node.tagName === "a")?.attributes.href).toBe("#t-m1");
});

test("↳ finished rolls up as the list draws rows: a branch's child under its chat, and a chat whose parent is archived on its own row", () => {
  const store = storeWith([
    created("A", "Top"),
    created("A2", "Branch of top", { branch: { chat: "A", from: "A", after: null } }),
    created("C", "Child of the branch", childOf("A2", "model")),
    triaged("A2", "C", { choice: "notify" }),
    created("P", "Archived parent"),
    event("P", "thread.archived", { archived: true }),
    created("Q", "Child of the archived parent", childOf("P", "model")),
    created("R", "Grandchild", { parent: { thread: "Q", by: "model", depth: 2 } }),
    triaged("Q", "R", { choice: "notify" }),
  ]);
  const marks = Object.fromEntries(["A", "A2", "C", "P", "Q", "R"].map((thread) => [thread, draw(store, <FinishedMark thread={thread} />)]));
  expect(marks.A).toContain('href="#t-A2"');
  expect(marks.Q).toContain('href="#t-Q"');
  expect([marks.A2, marks.C, marks.P, marks.R]).toEqual(["", "", "", ""]);
});

test("every row's mark after one more event costs a lookup, not a walk of every chat", () => {
  const events: StoredEvent[] = [];
  for (let i = 0; i < 2000; i++) events.push(created(`t${i}`, `Chat ${i}`), created(`t${i}k`, "Child", childOf(`t${i}`, "model")));
  const store = storeWith(events);
  const rows = Array.from({ length: 2000 }, (_, i) => <FinishedMark key={i} thread={`t${i}`} />);
  draw(store, <>{rows}</>);
  const times: number[] = [];
  for (let i = 0; i < 5; i++) {
    store.apply({ type: "event", event: event("t7", "msg.user", { text: `more ${i}`, clientId: `m${i}` }) });
    const started = performance.now();
    draw(store, <>{rows}</>);
    times.push(performance.now() - started);
  }
  console.log("ms per event for 2,000 rows:", times.map((t) => t.toFixed(1)).join(" "));
  expect(Math.min(...times)).toBeLessThan(60);
});

test("a note or continue never marks the list", () => {
  const store = storeWith([created("n1", "Top"), created("n2", "Child", childOf("n1", "model")), triaged("n1", "n2", { choice: "continue" })]);
  expect(draw(store, <FinishedMark thread="n1" />)).toBe("");
});

test("the parent's ⋯ sets what happens when a chat under it finishes, and the header says any choice but the worker's", async () => {
  const store = storeWith([created("w1", "Parent"), created("w2", "Child", childOf("w1", "model"))]);
  await mount(store, <ChildHeader thread="w1" />);
  const toggle = find(dom!.container, (node) => node.attributes?.["aria-label"] === "When a chat under this one finishes" && node.tagName === "button");
  await act(async () => reactProps(toggle).onClick());
  const items = findAll(dom!.container, (node) => node.attributes?.role === "menuitemradio").map((node) => node.textContent);
  expect(items).toEqual(["✓ Let a worker decide", "Always a note", "Always continue", "Always notify me"]);

  const always = find(dom!.container, (node) => node.textContent === "Always continue" && node.tagName === "button");
  await act(async () => reactProps(always).onClick());
  expect(posted).toEqual([{ url: "/api/threads/w1/children", body: { whenDone: "continue" } }]);
  expect(dom!.container.textContent).not.toContain("continues on its own");

  await act(async () => store.apply({ type: "event", event: event("w1", "children.when_done", { mode: "continue" }) }));
  expect(dom!.container.textContent).toContain("↳ continues on its own");
});

test("turning the switch on is the only time the browser is asked, and a refusal leaves it off", async () => {
  await mount(createStore(), <NotifySwitch />);
  expect(asked).toBe(0);
  const box = () => find(dom!.container, (node) => node.tagName === "input");
  permission = "denied";
  await act(async () => reactProps(box()).onChange({ target: { checked: true } }));
  expect(asked).toBe(1);
  expect(saved.has("desk.children.notify")).toBe(false);
  expect(dom!.container.textContent).toContain("didn't allow notifications");

  permission = "granted";
  await act(async () => reactProps(box()).onChange({ target: { checked: true } }));
  expect(saved.get("desk.children.notify")).toBe("on");
  await act(async () => reactProps(box()).onChange({ target: { checked: false } }));
  expect(saved.has("desk.children.notify")).toBe(false);
});

test("a notify that arrives live shows a notification with the chat's title and reason; one replayed at load never does", async () => {
  const store = storeWith([created("p1", "Parent"), created("p2", "Fix the upload test", childOf("p1", "model")), triaged("p1", "p2", { choice: "notify", reason: "old" })]);
  saved.set("desk.children.notify", "on");
  permission = "granted";
  await mount(store, <FinishNotifier store={store} status={null} page={null} />);
  await act(async () => store.apply({ type: "event", event: triaged("p1", "p2", { choice: "note" }) }));
  expect(shown).toEqual([]);

  await act(async () => store.apply({ type: "event", event: triaged("p1", "p2", { choice: "notify", reason: "tests pass" }) }));
  expect(shown).toEqual(["Fix the upload test finished — tests pass"]);

  saved.delete("desk.children.notify");
  await act(async () => store.apply({ type: "event", event: triaged("p1", "p2", { choice: "notify", reason: "again" }) }));
  expect(shown).toHaveLength(1);
});

test("a notify that arrives while the tab is hidden, where no frame runs, still notifies, once across tabs", async () => {
  const frames: (() => void)[] = [];
  (globalThis as any).requestAnimationFrame = (fn: () => void) => frames.push(fn);
  try {
    const store = storeWith([created("h1", "Parent"), created("h2", "Fix the upload test", childOf("h1", "model"))]);
    saved.set("desk.children.notify", "on");
    permission = "granted";
    await mount(store, <FinishNotifier store={store} status={null} page={null} />);
    const notice = triaged("h1", "h2", { choice: "notify", reason: "tests pass" });
    store.apply({ type: "event", event: notice });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(frames.length).toBeGreaterThan(0);
    expect(shown).toEqual(["Fix the upload test finished — tests pass"]);
    expect(tags).toEqual([notice.id]);
  } finally {
    delete (globalThis as any).requestAnimationFrame;
  }
});
