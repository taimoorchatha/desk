// A child's header line, the parent's list of its chats, and the task message.
import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StoredEvent } from "../../src/types.ts";
import { ChildHeader } from "../../src/web/packages/children/header.tsx";
import { ParentTask } from "../../src/web/packages/children/task.tsx";
import { needsYou } from "../../src/web/packages/needs-you/index.ts";
import { register, registeredIds, unregister } from "../../src/web/slots.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import { asked, childOf, created, event, find, findAll, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

// The list's gold marks are the needs-you package's thread.need. Only a
// missing registration is added, and taken away again at the end, so later
// files find the registry as it was.
const isOurs = !registeredIds().includes(needsYou.id);
if (isOurs) register(needsYou);
afterAll(() => {
  if (isOurs) unregister(needsYou.id);
});

function storeWith(events: StoredEvent[]) {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  store.apply({ type: "synced", cursor: store.get().cursor });
  return store;
}
const header = (store: ReturnType<typeof storeWith>, thread: string) =>
  renderToStaticMarkup(
    <StoreContext.Provider value={store}>
      <ChildHeader thread={thread} />
    </StoreContext.Provider>,
  );
const reply = (thread: string, usage: { input: number; output: number; cacheRead: number; cacheWrite: number }) =>
  event(thread, "msg.assistant", { executionId: "x", content: [], usage });

test("a child says it is under its parent, as a link", () => {
  const html = header(storeWith([created("a", "Plan the trip"), created("b", "Book flights", childOf("a"))]), "b");
  expect(html).toContain('↳ under <a href="#t-a">Plan the trip</a>');
  expect(html).not.toContain("budget");
});

test("a chat with no parent and no chats draws no header line", () => {
  expect(header(storeWith([created("a", "Alone")]), "a")).toBe("");
});

test("a model's child shows its budget spent, a cache read counting a tenth", () => {
  const events = [created("a", "Parent"), created("b", "Child", childOf("a", "model", 500000)), reply("b", { input: 1000, output: 500, cacheWrite: 500, cacheRead: 100000 })];
  const html = header(storeWith(events), "b");
  expect(html).toContain("budget 12k of 500k");
});

test("the budget goes once the owner writes in the child, and a child the owner started never had one", () => {
  const taken = storeWith([created("a", "Parent"), created("b", "Child", childOf("a", "model", 500000)), event("b", "msg.user", { text: "hi", clientId: "c1" })]);
  expect(header(taken, "b")).not.toContain("budget");
  expect(header(storeWith([created("a", "Parent"), created("b", "Child", childOf("a"))]), "b")).not.toContain("budget");
});

test("a task from the parent is not the owner's message: it doesn't end the budget", () => {
  const events = [created("a", "Parent"), created("b", "Child", childOf("a", "model", 1000)), event("b", "msg.user", { text: "do it", clientId: "task-1", from: { parent: { thread: "a", call: "c1" } } })];
  const html = header(storeWith(events), "b");
  expect(html).toContain("budget 0 of 1k");
});

test("the budget counts the chats under the child, less any the owner took over", () => {
  const events = [
    created("a", "Parent"),
    created("b", "Child", childOf("a", "model", 100000)),
    reply("b", { input: 1000, output: 0, cacheWrite: 0, cacheRead: 0 }),
    created("c", "Grandchild", childOf("b", "model")),
    reply("c", { input: 2000, output: 0, cacheWrite: 0, cacheRead: 0 }),
    created("d", "Taken over", childOf("b")),
    event("d", "msg.user", { text: "mine", clientId: "c2" }),
    reply("d", { input: 50000, output: 0, cacheWrite: 0, cacheRead: 0 }),
  ];
  expect(header(storeWith(events), "b")).toContain("budget 3k of 100k");
});

let dom: ReturnType<typeof installDom>;
let root: any;
afterEach(async () => {
  await act(async () => root?.unmount());
  dom?.uninstall();
});

test("a parent says how many chats it has, and the line lists them with their asks, leaving out a workflow's", async () => {
  const store = storeWith([
    created("a", "Plan the trip"),
    created("b", "Book flights", childOf("a")),
    created("c", "Find hotels", childOf("a")),
    created("w", "Agent", childOf("a", "workflow")),
    asked("c", "k1"),
  ]);
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () => root.render(<StoreContext.Provider value={store}><ChildHeader thread="a" /></StoreContext.Provider>));
  const toggle = find(dom.container, (node) => node.tagName === "button" && node.attributes["aria-expanded"] !== undefined);
  expect(toggle.textContent).toBe("↳ 2 chats");
  expect(findAll(dom.container, (node) => node.tagName === "li")).toEqual([]);

  await act(async () => reactProps(toggle).onClick());
  const items = findAll(dom.container, (node) => node.tagName === "li").map((item) => item.textContent);
  expect(items.sort()).toEqual(["Book flights", "Find hotels!Needs you: Allow undefined?"]);
});

test("Needs you (N) at the top of a chat's chats lists only those that need the owner, and goes once none does (issue #140)", async () => {
  const store = storeWith([
    created("a", "Plan the trip"),
    created("b", "Book flights", childOf("a")),
    created("c", "Find hotels", childOf("a")),
    created("d", "Rent a car", childOf("a")),
    event("c", "needs.you", { need: "answer", next: "pick a hotel" }),
    event("d", "perm.asked", { askId: "k1", tool: "run_command" }),
  ]);
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () => root.render(<StoreContext.Provider value={store}><ChildHeader thread="a" /></StoreContext.Provider>));
  const filter = () => find(dom.container, (node) => node.tagName === "button" && node.attributes["aria-pressed"] !== undefined);
  const items = () => findAll(dom.container, (node) => node.tagName === "li").map((item) => item.textContent);
  expect(filter().textContent).toBe("Needs you (2)");
  expect(filter().attributes["aria-pressed"]).toBe("false");
  expect(items()).toEqual([]);

  await act(async () => reactProps(filter()).onClick());
  expect(filter().attributes["aria-pressed"]).toBe("true");
  expect(items().sort()).toEqual(["Find hotels!Needs you: pick a hotel", "Rent a car!Needs you: Allow run_command?"]);

  await act(async () => {
    store.apply({ type: "event", event: event("c", "msg.user", { text: "the first", clientId: "m1" }) });
    store.apply({ type: "event", event: event("d", "perm.answered", { askId: "k1", decision: "allow_once" }) });
  });
  expect(filter()).toBeUndefined();
  expect(items()).toEqual([]);

  // A later need shows the filter again, not pressed: the list stays as the owner left it.
  await act(async () => store.apply({ type: "event", event: event("b", "needs.you", { need: "review", next: "check the dates" }) }));
  expect(filter().attributes["aria-pressed"]).toBe("false");
  expect(items()).toEqual([]);
});

test("the task a chat gave is shown with who gave it, and the owner's own message is left to the chat", () => {
  const store = storeWith([created("a", "Plan the trip"), created("b", "Child", childOf("a", "model"))]);
  const task = event("b", "msg.user", { text: "Find **cheap** flights", clientId: "task-1", from: { parent: { thread: "a", call: "c1" } } });
  const render = (message: StoredEvent) =>
    renderToStaticMarkup(<StoreContext.Provider value={store}><ParentTask event={message} events={[message]} store={store} /></StoreContext.Provider>);
  const html = render(task);
  expect(html).toContain('Task from <a href="#t-a">Plan the trip</a>');
  expect(html).toContain("<strong>cheap</strong>");
  expect(render(event("b", "msg.user", { text: "hi", clientId: "c1" }))).toBe("");
  expect(render(event("b", "msg.user", { text: "hi", clientId: "c2", from: { peer: "m1" } }))).toBe("");
});

test("the children package ships with desk, and the child-chats note belongs to it", async () => {
  const { builtinPackages } = await import("../../src/web/packages/index.ts");
  const { childChatsNote } = await import("../../src/web/packages/children/about.ts");
  const children = builtinPackages.find((pkg) => pkg.id === "children");
  expect(Object.keys(children?.slots ?? {})).toContain("chat.header");
  expect(childChatsNote.package).toBe("children");
});

test("the budget counts desk's own compaction calls, as the server's budget does", () => {
  const events = [
    created("a", "Parent"),
    created("b", "Child", childOf("a", "model", 100000)),
    reply("b", { input: 1000, output: 0, cacheWrite: 0, cacheRead: 0 }),
    event("b", "context.compacted", { how: "desk", by: "auto", through: "e1", model: "m", content: [], stopReason: "end_turn", usage: { input: 60000, output: 2000, cacheRead: 0, cacheWrite: 0 }, tokens: { before: 60000, after: 2000 } }),
  ];
  expect(header(storeWith(events), "b")).toContain("budget 63k of 100k");
});
