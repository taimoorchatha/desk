// Chats under chats in the thread list: folded under their parent, with a count,
// a "!" that rolls up, and no row for a workflow's agents. A chat's own ask
// shows as its gold needs-you mark (issue #140).
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { Sidebar } from "../../src/web/packages/threads/sidebar.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { needsYou } from "../../src/web/packages/needs-you/index.ts";
import { register, registeredIds, unregister } from "../../src/web/slots.tsx";
import { answered, asked, childOf, created, event, find, findAll, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

// The gold mark is the needs-you package's thread.mark. Only a missing
// registration is added, and taken away again at the end, so later files
// find the registry as it was.
const isOurs = !registeredIds().includes(needsYou.id);
if (isOurs) register(needsYou);
afterAll(() => {
  if (isOurs) unregister(needsYou.id);
});

const realFetch = globalThis.fetch;
let dom: ReturnType<typeof installDom>;
let root: any;
let store: Store;

async function mount(active: string | null = null) {
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  const sidebar = <Sidebar store={store} active={active} defaultWorkspace="/home/me" version="" />;
  await act(async () => root.render(<StoreContext.Provider value={store}>{sidebar}</StoreContext.Provider>));
}
const apply = (...events: ReturnType<typeof event>[]) => act(async () => events.forEach((each) => store.apply({ type: "event", event: each })));

beforeEach(() => {
  globalThis.fetch = (async () => Response.json({ ok: true })) as any;
  store = createStore();
  store.apply({ type: "event", event: created("a", "Plan the trip") });
  store.apply({ type: "event", event: created("b", "Book flights", childOf("a")) });
  store.apply({ type: "event", event: created("c", "Find hotels", childOf("a")) });
  store.apply({ type: "event", event: created("w", "Workflow agent", childOf("a", "workflow")) });
  store.apply({ type: "synced", cursor: store.get().cursor });
});

afterEach(async () => {
  await act(async () => root.unmount());
  dom.uninstall();
  globalThis.fetch = realFetch;
});

const link = (thread: string) => find(dom.container, (node) => node.tagName === "a" && node.attributes.href === `#t-${thread}`);
const lines = () => findAll(dom.container, (node) => node.attributes?.class === "child-line");
const marks = () => findAll(dom.container, (node) => node.attributes?.class === "child-needs");
const goldMarks = () => findAll(dom.container, (node) => node.attributes?.class === "needs-you");

test("chats under a chat fold into one line with a count, and a workflow's agents never show", async () => {
  await mount();
  expect(link("a")).toBeDefined();
  expect(link("b")).toBeUndefined();
  expect(lines().map((line) => line.textContent)).toEqual(["▸ 2 chats"]);
  expect(link("w")).toBeUndefined();
});

test("the line unfolds the chats as indented rows, and folds them again", async () => {
  await mount();
  const toggle = () => find(lines()[0], (node) => node.tagName === "button");
  await act(async () => reactProps(toggle()).onClick());
  expect(link("b")).toBeDefined();
  expect(link("c")).toBeDefined();
  expect(link("w")).toBeUndefined();
  expect(lines()[0].textContent).toBe("▾ 2 chats");
  expect(link("b").parentNode.textContent.startsWith("↳")).toBe(true);
  expect(reactProps(link("b").parentNode).style.paddingLeft).toBeGreaterThan(reactProps(link("a").parentNode).style?.paddingLeft ?? 0);

  await act(async () => reactProps(toggle()).onClick());
  expect(link("b")).toBeUndefined();
});

test("the line counts the chats directly under it, and a child as running when anything under it runs", async () => {
  await apply(created("d", "Compare prices", childOf("b")), event("d", "execution.started", { executionId: "x1" }));
  await mount();
  // b and c are under a; d, running, is under b.
  expect(lines().map((line) => line.textContent)).toEqual(["▸ 2 chats · 1 running"]);
  await act(async () => reactProps(find(lines()[0], (node) => node.tagName === "button")).onClick());
  expect(lines().map((line) => line.textContent)).toEqual(["▾ 2 chats · 1 running", "▸ 1 chat · 1 running"]);
});

test("an ask in a folded chat puts a ! on the top visible row, and answering it takes the ! away", async () => {
  await mount();
  expect(marks()).toEqual([]);
  await apply(asked("c", "k1"));
  expect(marks()).toHaveLength(1);
  expect(link("a").parentNode.textContent).toContain("!");

  await act(async () => reactProps(find(lines()[0], (node) => node.tagName === "button")).onClick());
  // Unfolded, the ! goes, and the chat that asks carries its gold mark.
  expect(marks()).toEqual([]);
  expect(goldMarks()).toHaveLength(1);
  expect(link("c").parentNode.textContent).toContain("Needs you");
  expect(link("a").parentNode.textContent).not.toContain("!");

  await apply(answered("c", "k1"));
  expect(marks()).toEqual([]);
  expect(goldMarks()).toEqual([]);
});

test("an ask in a chat with no chats of its own draws no !, only its gold mark", async () => {
  await apply(created("solo", "Alone"), asked("solo", "k2"));
  await mount();
  expect(marks()).toEqual([]);
  expect(link("solo").parentNode.textContent).toContain("Needs you");
});

test("a chat that is open shows even when its parent was folded", async () => {
  await mount("c");
  expect(link("c")).toBeDefined();
  expect(lines()[0].textContent).toBe("▾ 2 chats");
});

test("a child of a branch hangs under the branch's chat", async () => {
  await apply(event("a2", "thread.created", { title: "Branch", model: "m", effort: "high", system: "s", branch: { chat: "a", from: "a", after: null, through: "x", how: "edit" } }));
  await apply(created("e", "Under the branch", childOf("a2")));
  await mount();
  expect(lines().map((line) => line.textContent)).toEqual(["▸ 3 chats"]);
});

test("a child archived on its own is listed under Archived, and one archived with its parent is not", async () => {
  await apply(event("b", "thread.archived", { archived: true }));
  await mount();
  expect(lines().map((line) => line.textContent)).toEqual(["▸ 1 chat"]);
  const archived = find(dom.container, (node) => node.tagName === "details");
  expect(archived.textContent).toContain("Archived (1)");
  expect(find(archived, (node) => node.tagName === "a" && node.attributes.href === "#t-b")).toBeDefined();

  await act(async () => root.unmount());
  dom.uninstall();
  await apply(event("a", "thread.archived", { archived: true }), event("c", "thread.archived", { archived: true }));
  await mount();
  const section = find(dom.container, (node) => node.tagName === "details");
  expect(section.textContent).toContain("Archived (1)");
  expect(find(section, (node) => node.tagName === "a" && node.attributes.href === "#t-c")).toBeUndefined();
});

test("a running chat whose parent is archived still shows at the top, with its running dot", async () => {
  await apply(event("a", "thread.archived", { archived: true }), event("b", "execution.started", { executionId: "x1" }));
  await mount();
  const row = link("b").parentNode;
  expect(row).toBeDefined();
  expect(row.textContent).toContain("replying");
});

test("an ask and a run in a branch of a folded chat show on the folded line and the top row", async () => {
  const branch = { chat: "b", from: "b", after: null, through: "x", how: "subtask" };
  await apply(event("b2", "thread.created", { title: "Try another", model: "m", effort: "high", system: "s", branch }));
  await apply(event("b2", "execution.started", { executionId: "x2" }), asked("b2", "k9"));
  await mount();
  expect(lines().map((line) => line.textContent)).toEqual(["▸ 2 chats · 1 running"]);
  expect(marks()).toHaveLength(1);
  expect(link("a").parentNode.textContent).toContain("!");
});

test("opening a branch of a child unfolds the family and marks the child's row active", async () => {
  const branch = { chat: "b", from: "b", after: null, through: "x", how: "edit" };
  await apply(event("b2", "thread.created", { title: "Edit", model: "m", effort: "high", system: "s", branch }));
  await mount("b2");
  expect(link("b")).toBeDefined();
  expect(link("b").parentNode.attributes.class).toContain("active");
});
