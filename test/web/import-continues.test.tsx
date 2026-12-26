// The links between a record and the chats that continue it, and "Continue
// from this summary" once a summary chat's reply is done.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { ContinuedIn, ContinuesHeader } from "../../src/web/packages/import/continues.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { created, event, find, findAll, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

type Call = { method: string; url: string; body?: any };
let calls: Call[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  (globalThis as any).location = { hash: "" };
  calls = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return Response.json({ id: "next-chat" });
  }) as typeof fetch;
});
afterEach(() => {
  delete (globalThis as any).location;
  globalThis.fetch = realFetch;
});

const record = created("r", 'Fix the <i>flaky</i> test', { kind: "imported", provider: "imported", imported: { source: "codex", id: "c1", batch: "b1", format: 1 } });
const continued = created("c", "Fix the <i>flaky</i> test", { continues: { record: "r", through: "m9", how: "whole" } });
const summary = created("s", "Summary of Fix the flaky test", { model: "gpt-5.5", provider: "openai", tools: [], continues: { record: "r", through: "m9", how: "summarize" } });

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
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { dom, text: () => dom.container.textContent as string, done };
}

test("a continued chat names its record and where it came from, with a link to open it", async () => {
  const view = await mount(storeWith([record, continued]), <ContinuesHeader thread="c" />);
  expect(view.text()).toBe('Continues "Fix the <i>flaky</i> test", imported from Codex · Open');
  expect(findAll(view.dom.container, (node) => node.tagName === "i")).toHaveLength(0);
  expect(find(view.dom.container, (node) => node.tagName === "a").attributes.href).toBe("#t-r");
  await view.done();
});

test("an ordinary chat draws no line, and an undone record is named as undone", async () => {
  const plain = await mount(storeWith([created("p", "Mine")]), <ContinuesHeader thread="p" />);
  expect(plain.text()).toBe("");
  await plain.done();
  const view = await mount(storeWith([record, continued, event("r", "import.hidden", { batch: "b1", hidden: true })]), <ContinuesHeader thread="c" />);
  expect(view.text()).toContain("its import was undone");
  await view.done();
});

test("the record lists the chats it was continued in", async () => {
  const store = storeWith([record, continued, summary, created("x", "Other")]);
  const view = await mount(store, <ContinuedIn store={store} record="r" />);
  expect(view.text()).toBe("Continued in Fix the <i>flaky</i> test, Summary of Fix the flaky test");
  const links = findAll(view.dom.container, (node) => node.tagName === "a").map((node) => node.attributes.href);
  expect(links).toEqual(["#t-c", "#t-s"]);
  await view.done();
});

test("a summary chat offers to continue from it only once its reply is done, on its own model", async () => {
  const store = storeWith([record, summary, event("s", "execution.started", { executionId: "x1" })]);
  const view = await mount(store, <ContinuesHeader thread="s" />);
  expect(view.text()).toContain('Summarizes "Fix the <i>flaky</i> test"');
  expect(view.text()).not.toContain("Continue from this summary");
  await act(async () => store.apply({ type: "event", event: event("s", "execution.ended", { executionId: "x1", outcome: "done" }) }));
  const button = () => find(view.dom.container, (node) => node.tagName === "button" && node.textContent === "Continue from this summary");
  await act(async () => reactProps(button()).onClick({}));
  await act(async () => reactProps(find(view.dom.container, (node) => node.tagName === "textarea")).onChange({ target: { value: "Pick it up" } }));
  await act(async () => reactProps(find(view.dom.container, (node) => node.tagName === "button" && node.textContent === "Continue")).onClick({}));
  const sent = calls.find((call) => call.method === "POST")!;
  expect(sent.url).toBe("/api/imports/records/r/continue");
  expect(sent.body).toMatchObject({ how: "summary", summary: "s", text: "Pick it up", model: "gpt-5.5", provider: "openai" });
  expect(location.hash).toBe("#t-next-chat");
  await view.done();
});

test("a summary that failed offers nothing", async () => {
  const store = storeWith([record, summary, event("s", "execution.started", { executionId: "x1" }), event("s", "execution.ended", { executionId: "x1", outcome: "failed" })]);
  const view = await mount(store, <ContinuesHeader thread="s" />);
  expect(view.text()).not.toContain("Continue from this summary");
  await view.done();
});

test("a second continue from a summary still on screen is a new draft, so desk makes a second chat", async () => {
  const store = storeWith([record, summary, event("s", "execution.started", { executionId: "x1" }), event("s", "execution.ended", { executionId: "x1", outcome: "done" })]);
  const view = await mount(store, <ContinuesHeader thread="s" />);
  const button = (text: string) => find(view.dom.container, (node) => node.tagName === "button" && node.textContent === text);
  const textarea = () => find(view.dom.container, (node) => node.tagName === "textarea");
  async function continueWith(text: string) {
    await act(async () => reactProps(button("Continue from this summary")).onClick({}));
    await act(async () => reactProps(textarea()).onChange({ target: { value: text } }));
    await act(async () => reactProps(button("Continue")).onClick({}));
  }
  await continueWith("First question");
  // The view stays mounted in its pane: the form closes, its words gone.
  expect(textarea()).toBeUndefined();
  await continueWith("Second question");
  const sent = calls.filter((call) => call.method === "POST").map((call) => call.body);
  expect(sent.map((body) => body.text)).toEqual(["First question", "Second question"]);
  expect(sent[0].clientId).not.toBe(sent[1].clientId);
  await view.done();
});

// "Continue from here" on the owner's message, then Summarize, left the words to rewrite for this box.
test("a summary of a cut opens its box with the owner's words, and a sent one forgets them", async () => {
  const stored = new Map([["desk.summary-draft.s", "Why is this flaky?"]]);
  (globalThis as any).sessionStorage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v), removeItem: (k: string) => stored.delete(k) };
  try {
    const store = storeWith([record, summary, event("s", "execution.started", { executionId: "x1" }), event("s", "execution.ended", { executionId: "x1", outcome: "done" })]);
    const view = await mount(store, <ContinuesHeader thread="s" />);
    expect(reactProps(find(view.dom.container, (node) => node.tagName === "textarea")).value).toBe("Why is this flaky?");
    await act(async () => reactProps(find(view.dom.container, (node) => node.tagName === "button" && node.textContent === "Continue")).onClick({}));
    expect(calls.find((call) => call.method === "POST")!.body.text).toBe("Why is this flaky?");
    expect(stored.has("desk.summary-draft.s")).toBe(false);
    await view.done();
  } finally {
    delete (globalThis as any).sessionStorage;
  }
});

// A record has one chat in place (#127), and a summary can't be carried into it.
test("a summary of a record already continued in place says so instead of offering to continue", async () => {
  const done = [event("s", "execution.started", { executionId: "x1" }), event("s", "execution.ended", { executionId: "x1", outcome: "done" })];
  const inPlace = created("k", "Fix the flaky test", { continues: { record: "r", through: "m9", how: "whole", inPlace: true } });
  const view = await mount(storeWith([record, summary, ...done, inPlace]), <ContinuesHeader thread="s" />);
  expect(view.text()).toContain("This chat already goes on in place, so this summary can't be carried into it.");
  expect(view.text()).not.toContain("Continue from this summary");
  expect(find(view.dom.container, (node) => node.tagName === "a" && node.textContent === "Open it").attributes.href).toBe("#t-k");
  await view.done();
});

test("a summary whose record another tab continued in place first sends nothing more", async () => {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url });
    return Response.json({ id: "k", existing: true });
  }) as typeof fetch;
  const store = storeWith([record, summary, event("s", "execution.started", { executionId: "x1" }), event("s", "execution.ended", { executionId: "x1", outcome: "done" })]);
  const view = await mount(store, <ContinuesHeader thread="s" />);
  await act(async () => reactProps(find(view.dom.container, (node) => node.tagName === "button" && node.textContent === "Continue from this summary")).onClick({}));
  await act(async () => reactProps(find(view.dom.container, (node) => node.tagName === "textarea")).onChange({ target: { value: "Pick it up" } }));
  await act(async () => reactProps(find(view.dom.container, (node) => node.tagName === "button" && node.textContent === "Continue")).onClick({}));
  expect(calls.filter((call) => call.method === "POST").map((call) => call.url)).toEqual(["/api/imports/records/r/continue"]);
  expect(location.hash).toBe("");
  await act(async () => store.apply({ type: "event", event: created("k", "Fix the flaky test", { continues: { record: "r", through: "m9", how: "whole", inPlace: true } }) }));
  expect(view.text()).toContain("This chat already goes on in place");
  await view.done();
});
