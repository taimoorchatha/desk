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
