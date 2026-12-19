// "New chat under this one": the row's menu opens New thread's panel with the
// parent's folder, model and effort, and Start posts the parent.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { refreshModels } from "../../src/web/models.ts";
import { Sidebar } from "../../src/web/packages/threads/sidebar.tsx";
import { createStore, type Store } from "../../src/web/store.ts";
import { childOf, created, event, find, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";
import { modelButton } from "./model-picker-kit.ts";

const models = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1, efforts: ["low", "medium", "high"] },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 1, efforts: ["low", "medium", "high"] },
];
const defaults = { model: "claude-sonnet-4-6", effort: "high", workspace: "/home/me/work", title: "T", system: "s" };
const realFetch = globalThis.fetch;
let posted: { path: string; body: any }[];
let answer: () => Response;
let dom: ReturnType<typeof installDom>;
let root: any;
let store: Store;

beforeEach(async () => {
  posted = [];
  answer = () => Response.json({ id: "t9" });
  (globalThis as any).location = { hash: "" };
  (globalThis as any).localStorage = { getItem: () => null, setItem: () => {} };
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.body) {
      posted.push({ path, body: JSON.parse(String(init.body)) });
      return answer();
    }
    if (path === "/api/models") return Response.json(models);
    if (path === "/api/settings") return Response.json({ effective: { defaults }, file: {}, problem: null, versions: [] });
    return Response.json([]);
  }) as any;
  await refreshModels();
  store = createStore();
  store.apply({ type: "event", event: created("a", "Plan the trip", { model: "claude-opus-5-5", effort: "low", workspace: "/home/me/trip" }) });
  store.apply({ type: "event", event: created("b", "Book flights", childOf("a")) });
  store.apply({ type: "synced", cursor: store.get().cursor });
  dom = installDom();
  const element = Object.getPrototypeOf(dom.container);
  element.getBoundingClientRect = () => ({ bottom: 40 });
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () => root.render(<Sidebar store={store} active={null} defaultWorkspace="/home/me" version="" />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  delete Object.getPrototypeOf(dom.container).getBoundingClientRect;
  dom.uninstall();
  globalThis.fetch = realFetch;
  for (const name of ["localStorage", "location"]) delete (globalThis as any)[name];
});

const button = (text: string) => find(dom.container, (node) => node.tagName === "button" && node.textContent === text);
const carryBox = () => find(dom.container, (node) => node.tagName === "label" && node.attributes?.class === "nt-carry")?.childNodes[0];
const link = (thread: string) => find(dom.container, (node) => node.tagName === "a" && node.attributes.href === `#t-${thread}`);
const panel = () => find(dom.container, (node) => node.attributes?.role === "dialog");
const field = (label: string) => find(dom.container, (node) => node.tagName === "label" && node.textContent.startsWith(label))?.childNodes[1];
const click = (node: any) => act(async () => reactProps(node).onClick({ detail: 1 }));
async function newUnder(thread: string) {
  const row = link(thread).parentNode;
  await click(find(row, (node) => node.attributes?.["aria-label"] === "Thread actions"));
  await click(button("New chat under this one"));
}

test("the panel is titled for the parent and starts from the parent's folder, model and effort", async () => {
  await newUnder("a");
  expect(panel().attributes["aria-label"]).toBe('New chat under "Plan the trip"');
  expect(panel().textContent).toContain('New chat under "Plan the trip"');
  expect(reactProps(field("Folder")).value).toBe("/home/me/trip");
  expect(modelButton(dom.container).attributes["aria-label"]).toBe("Model: Claude Opus 5.5");
  expect(reactProps(field("Effort")).value).toBe("low");
});

test("a model or effort the owner changed in the parent since it was made is the one offered", async () => {
  await act(async () => {
    store.apply({ type: "event", event: event("a", "thread.model_changed", { model: "claude-sonnet-4-6" }) });
    store.apply({ type: "event", event: event("a", "thread.effort_changed", { effort: "medium" }) });
  });
  await newUnder("a");
  expect(modelButton(dom.container).attributes["aria-label"]).toBe("Model: Claude Sonnet 4.6");
  expect(reactProps(field("Effort")).value).toBe("medium");
});

test("Start posts the parent and what the panel holds; carry goes only when its box is ticked", async () => {
  await newUnder("a");
  await click(button("Start"));
  expect(posted).toEqual([{ path: "/api/threads", body: { workspace: "/home/me/trip", model: "claude-opus-5-5", effort: "low", parent: "a" } }]);
  expect(location.hash).toBe("#t-t9");

  await newUnder("a");
  await act(async () => reactProps(carryBox()).onChange({ target: { checked: true } }));
  await click(button("Start"));
  expect(posted[1]!.body).toEqual({ ...posted[0]!.body, carry: true });
});

test("a chat under a chat can have its own, and the same parent asked twice opens the panel again", async () => {
  await act(async () => reactProps(find(dom.container, (node) => node.tagName === "button" && node.textContent === "▸ 1 chat")).onClick());
  await newUnder("b");
  expect(panel().attributes["aria-label"]).toBe('New chat under "Book flights"');
  await click(button("Start"));
  expect(posted[0]!.body.parent).toBe("b");

  await newUnder("b");
  expect(panel()).toBeDefined();
});

test("the owner's refusal, such as too deep, shows in the panel and the panel stays", async () => {
  answer = () => new Response("Chats nest at most 3 deep. Start this one under a chat higher up.", { status: 409 });
  await newUnder("a");
  await click(button("Start"));
  expect(panel()).toBeDefined();
  expect(find(dom.container, (node) => node.attributes?.class === "error")?.textContent).toContain("Chats nest at most 3 deep");
});

test("a plain New thread carries no parent and no carry box", async () => {
  await click(find(dom.container, (node) => node.attributes?.["aria-label"] === "New thread options"));
  expect(panel()).toBeDefined();
  expect(carryBox()).toBeUndefined();
  await click(button("Start"));
  expect(posted[0]!.body.parent).toBeUndefined();
});
