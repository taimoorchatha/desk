// "Needs you (N)" at the top of the thread list (issue #140): it counts the
// chats that need the owner, a card or a typed need, theirs or a branch's,
// shows only those when pressed, and goes once none does.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { Sidebar } from "../../src/web/packages/threads/sidebar.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { needsYou } from "../../src/web/packages/needs-you/index.ts";
import { register, registeredIds, unregister } from "../../src/web/slots.tsx";
import { childOf, created, event, find, findAll, reactProps } from "./children-kit.tsx";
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

beforeEach(async () => {
  globalThis.fetch = (async () => Response.json({ ok: true })) as any;
  store = createStore();
  for (const each of [
    created("a", "Plan the trip"),
    created("b", "Book flights", childOf("a")),
    created("c", "Pack"),
    created("d", "Write the report"),
    event("a2", "thread.created", { title: "Branch", model: "m", effort: "high", system: "s", branch: { chat: "d", from: "d", after: null, through: "x", how: "edit" } }),
  ]) store.apply({ type: "event", event: each });
  store.apply({ type: "synced", cursor: store.get().cursor });
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  const sidebar = <Sidebar store={store} active={null} defaultWorkspace="/home/me" version="" />;
  await act(async () => root.render(<StoreContext.Provider value={store}>{sidebar}</StoreContext.Provider>));
});

afterEach(async () => {
  await act(async () => root.unmount());
  dom.uninstall();
  globalThis.fetch = realFetch;
});

const apply = (...events: ReturnType<typeof event>[]) => act(async () => events.forEach((each) => store.apply({ type: "event", event: each })));
const filter = () => find(dom.container, (node) => node.tagName === "button" && node.attributes.class === "needs-filter");
const rows = () => findAll(dom.container, (node) => node.tagName === "li" && node.attributes["data-thread"] !== undefined).map((node) => node.attributes["data-thread"]);

test("with nothing needing the owner there is no filter", () => {
  expect(filter()).toBeUndefined();
  expect(rows().sort()).toEqual(["a", "c", "d"]);
});

test("it counts a folded child's typed need and a branch's card, and pressed it lists only those chats", async () => {
  await apply(event("b", "needs.you", { need: "review", next: "look over the plan" }), event("a2", "perm.asked", { askId: "k1", tool: "run_command" }));
  expect(filter().textContent).toBe("Needs you (2)");
  expect(filter().attributes["aria-pressed"]).toBe("false");

  await act(async () => reactProps(filter()).onClick());
  expect(filter().attributes["aria-pressed"]).toBe("true");
  expect(rows().sort()).toEqual(["b", "d"]);
  expect(find(dom.container, (node) => node.attributes?.["data-thread"] === "b").textContent).toContain("Needs you: look over the plan");

  await act(async () => reactProps(filter()).onClick());
  expect(rows().sort()).toEqual(["a", "c", "d"]);
});

test("once the owner acts on the last one, the filter goes and the whole list is back", async () => {
  await apply(event("c", "needs.you", { need: "answer", next: "say which bag" }));
  await act(async () => reactProps(filter()).onClick());
  expect(rows()).toEqual(["c"]);
  await apply(event("c", "msg.user", { text: "the blue one", clientId: "m1" }));
  expect(filter()).toBeUndefined();
  expect(rows().sort()).toEqual(["a", "c", "d"]);

  // A later need, hours on, shows the filter again, not pressed: the whole list stays.
  await apply(event("a", "needs.you", { need: "review", next: "look at the plan" }));
  expect(filter().attributes["aria-pressed"]).toBe("false");
  expect(rows().sort()).toEqual(["a", "c", "d"]);
});

const rowOf = (id: string) => find(dom.container, (node) => node.tagName === "li" && node.attributes["data-thread"] === id);

test("a branch's typed need is drawn on its chat's row, as the filter counts it", async () => {
  await apply(event("a2", "needs.you", { need: "answer", next: "pick the chart style" }));
  expect(filter().textContent).toBe("Needs you (1)");
  expect(rowOf("d").textContent).toContain("Needs you: pick the chart style");
  await act(async () => reactProps(filter()).onClick());
  expect(rows()).toEqual(["d"]);
  expect(rowOf("d").textContent).toContain("Needs you: pick the chart style");
});

test("the owner writing in a branch, after a Retry or an Edit, answers the need the chat's first thread left", async () => {
  await apply(event("d", "msg.user", { text: "plan the move", clientId: "m1" }), event("d", "needs.you", { need: "answer", next: "reply yes to both" }));
  expect(filter().textContent).toBe("Needs you (1)");
  expect(rowOf("d").textContent).toContain("Needs you: reply yes to both");
  await apply(event("a2", "msg.user", { text: "thanks, go with that", clientId: "m2" }));
  expect(filter()).toBeUndefined();
  expect(rowOf("d").textContent).not.toContain("Needs you");
});
