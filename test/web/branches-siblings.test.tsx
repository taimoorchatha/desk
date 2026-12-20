// The switcher under the message where a chat's branches part.
import { expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { createStore } from "../../src/web/store.ts";
import { browserOn, created, event, feed, forked, mount, propsOf } from "./branches-kit.tsx";

browserOn("#t-t2");

const alsoBranch = { chat: "t1", from: "t1", after: "a1", through: "e5", how: "after" };
// Another answer after the same reply, and an edit that has no message yet.
function threeWays() {
  const store = forked();
  feed(store, [
    event("t3", "thread.created", { ...created, title: "cat names", branch: alsoBranch }),
    event("t3", "msg.user", { text: "Another idea", clientId: "c5" }),
    event("t4", "thread.created", { ...created, title: "unsent", branch: { ...alsoBranch, after: null, how: "edit" } }),
  ]);
  return store;
}

test("the branch under the point shows its place among its alternatives, and an unsent edit isn't one", () => {
  const html = renderToStaticMarkup(<App store={threeWays()} />);
  expect(html).toContain("2 / 3");
  expect(html.indexOf("Shorter ones")).toBeLessThan(html.indexOf("2 / 3"));
});

test("a view that ends at the point has its switcher under the reply, and the next step opens the next branch", async () => {
  (globalThis as any).location.hash = "#t-t1";
  let saved = "";
  (globalThis as any).localStorage = { getItem: () => null, setItem: (_: string, value: string) => (saved = value) };
  const { page, done } = await mount(threeWays());
  expect(page.textContent).toContain("1 / 3");
  const stepper = (node: any) => node.tagName === "button" && node.attributes["aria-label"] === "Next branch";
  await act(async () => propsOf(page, stepper).onClick());
  expect(JSON.parse(saved).root.tabs.map((tab: any) => tab.thread)).toEqual(["t2"]);
  await done();
});

test("the last alternative can only step back, and a chat without branches has no switcher", async () => {
  const html = renderToStaticMarkup(<App store={forked()} />);
  expect(html).toContain("2 / 2");
  expect(html).toMatch(/aria-label="Next branch"[^>]*disabled/);
  expect(html).not.toMatch(/aria-label="Previous branch"[^>]*disabled/);
  (globalThis as any).location.hash = "#t-t1";
  const alone = createStore();
  feed(alone, [event("t1", "thread.created", created), event("t1", "msg.user", { text: "Hi", clientId: "c1" })]);
  expect(renderToStaticMarkup(<App store={alone} />)).not.toContain("branch-switcher");
});

// A Retry whose answers start with a step that only calls a tool.
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const toolStep = (x: string, call: string) => ({ executionId: x, model: "m", content: [{ type: "tool_use", id: call, name: "list_files", input: {} }], stopReason: "tool_use", usage });
const answer = (x: string, text: string) => ({ executionId: x, model: "m", content: [{ type: "text", text, citations: null }], stopReason: "end_turn", usage });

function run(thread: string, x: string, call: string, text: string, ids: string[]) {
  return [
    event(thread, "execution.started", { executionId: x }),
    event(thread, "msg.assistant", toolStep(x, call), ids[0]),
    event(thread, "tool.started", { executionId: x, callId: call, name: "list_files", input: {}, title: "list files", kind: "read" }),
    event(thread, "tool.ended", { executionId: x, callId: call, output: "a.txt", isError: false }, ids[1]),
    event(thread, "msg.assistant", answer(x, text), ids[2]),
    event(thread, "execution.ended", { executionId: x, outcome: "done" }),
  ];
}

test("a Retry whose answers start with a tool step shows its switcher under the answer", () => {
  (globalThis as any).location.hash = "#t-t1";
  const store = createStore();
  feed(store, [event("t1", "thread.created", created), event("t1", "msg.user", { text: "What files are here?", clientId: "c1" }, "q1"), ...run("t1", "x1", "call1", "Just a.txt", ["r1", "te1", "r2"])]);
  const retry = { chat: "t1", from: "t1", after: "q1", through: "q1", how: "after" };
  feed(store, [event("t2", "thread.created", { ...created, branch: retry }), ...run("t2", "x2", "call2", "Only a.txt here", ["s1", "tf1", "s2"])]);
  expect(renderToStaticMarkup(<App store={store} />)).toContain("1 / 2");
  (globalThis as any).location.hash = "#t-t2";
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("2 / 2");
  expect(html.indexOf("Only a.txt here")).toBeLessThan(html.indexOf("2 / 2"));
});
