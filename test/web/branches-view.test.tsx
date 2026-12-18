// A branch's chat: the parent's messages up to the fork, shown once, then a
// divider and the branch's own, with running state going by the tab's own thread.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { createStore } from "../../src/web/store.ts";
import { browserOn, created, event, feed, forked } from "./branches-kit.tsx";

browserOn("#t-t2");

const count = (html: string, text: string) => html.split(text).length - 1;

test("a branch shows its parent's messages once, then the divider, then its own", () => {
  const html = renderToStaticMarkup(<App store={forked()} />);
  expect(count(html, "Rex is a fine name")).toBe(1);
  expect(html.indexOf("Rex is a fine name")).toBeLessThan(html.indexOf("starts here"));
  expect(html.indexOf("starts here")).toBeLessThan(html.indexOf("Shorter ones"));
  expect(html).toContain("from <a href=\"#t-t1\">main</a>");
});

// UAT run TE (G222): a branch with no message yet read "New thread" in the
// divider while its tab and the tree called it "New branch".
test("the divider names a branch the way its tab does before a message names it", () => {
  const store = createStore();
  const branch = { chat: "t1", from: "t1", after: "a1", through: "e5", how: "after" };
  feed(store, [
    event("t1", "thread.created", created),
    event("t1", "msg.user", { text: "Pick a pet name", clientId: "c1" }, "q1"),
    event("t1", "msg.assistant", { executionId: "x1", model: "m", content: [{ type: "text", text: "Rex", citations: null }], stopReason: "end_turn", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }, "a1"),
    event("t2", "thread.created", { ...created, branch }),
  ]);
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).toContain("Branch &quot;New branch&quot; starts here");
  expect(html).not.toContain("Branch &quot;New thread&quot;");
});

test("a title with markup shows as text", () => {
  const html = renderToStaticMarkup(<App store={forked("<b>x</b>")} />);
  expect(html).not.toContain("<b>x</b>");
  expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
});

test("the parent replying after the fork shows nothing in the branch", () => {
  const store = forked();
  feed(store, [event("t1", "msg.user", { text: "Later in main", clientId: "c3" }), event("t1", "execution.started", { executionId: "x2" })]);
  store.apply({ type: "live.text", thread: "t1", executionId: "x2", delta: "streaming in main" });
  const html = renderToStaticMarkup(<App store={store} />);
  expect(html).not.toContain("Later in main");
  expect(html).not.toContain("streaming in main");
  expect(html).not.toContain(">Stop<");
});

test("the view keeps its identity until something it reads changes, then follows a redaction in the parent", () => {
  const store = forked();
  const first = store.viewOf("t2");
  expect(store.viewOf("t2")).toBe(first);
  feed(store, [event("t2", "msg.user", { text: "More", clientId: "c4" })]);
  const second = store.viewOf("t2");
  expect(second).not.toBe(first);
  feed(store, [event("t1", "event.redacted", { target: "q1", reason: "" })]);
  expect(store.viewOf("t2")).not.toBe(second);
  const redacted = store.viewOf("t2").find((each) => each.id === "q1")!;
  expect((redacted.data as { text: string }).text).toBe("[redacted]");
});
