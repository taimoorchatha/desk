// The notice inside the real App, where the status banner remounts as a page opens and closes.
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { act } from "react";
import type { PoolState } from "../../src/types.ts";
import { App } from "../../src/web/app.tsx";
import { SEE_CHATS_HREF, NOTICE_AFTER_MS } from "../../src/web/packages/pool/notice.tsx";
import { definePackage, register, unregister } from "../../src/web/slots.tsx";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const strained: PoolState = { type: "pool.state", strain: "strained", reason: "memory nearly full", deskPercent: 18, totalPercent: 40, memoryPercent: 61, commands: 0, cores: {} };
const status = { llm: "anthropic", version: "1", defaultWorkspace: "/w", sandbox: { kind: "seatbelt" } };

let dom: ReturnType<typeof installDom>;
let root: any;
let store = createStore();
const realFetch = globalThis.fetch;

beforeEach(async () => {
  jest.useFakeTimers();
  (globalThis as any).fetch = async () => Response.json(status);
  (globalThis as any).location = { hostname: "127.0.0.1", hash: "#t-t1", pathname: "/", search: "" };
  (globalThis as any).history = { replaceState() {} };
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  register(definePackage({ id: "test-activity", slots: { page: { path: "activity", render: () => <p>activity page</p> } } }));
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  store = createStore();
  await act(async () => root.render(<App store={store} />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  unregister("test-activity");
  dom.uninstall();
  jest.useRealTimers();
  globalThis.fetch = realFetch;
  for (const name of ["location", "history", "matchMedia"]) delete (globalThis as any)[name];
});

const text = () => dom.container.textContent as string;
const advance = (ms: number) => act(async () => jest.advanceTimersByTime(ms));
const goTo = (hash: string) =>
  act(async () => {
    (globalThis as any).location.hash = hash;
    window.dispatchEvent(new Event("hashchange"));
  });
const noticeCount = () => text().split("strained for 3 minutes").length - 1;

function find(node: any, nodeName: string, label: string): any {
  if (node.nodeName === nodeName && node.textContent === label) return node;
  for (const child of node.childNodes ?? []) {
    const found = find(child, nodeName, label);
    if (found) return found;
  }
  return null;
}
const propsOf = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];

test("going to a page and back mid-spell neither restarts the 3 minutes nor brings back a shown notice", async () => {
  await act(async () => store.apply(strained));
  await advance(NOTICE_AFTER_MS - 60_000);
  await goTo("#elsewhere");
  await goTo("#t-t1");
  await advance(60_000);
  expect(noticeCount()).toBe(1);
  await goTo("#elsewhere");
  await advance(NOTICE_AFTER_MS);
  expect(noticeCount()).toBe(1);
});

test("a dismissal survives going to a page and back", async () => {
  await act(async () => store.apply(strained));
  await advance(NOTICE_AFTER_MS);
  await act(async () => propsOf(find(dom.container, "BUTTON", "Dismiss")).onClick());
  await goTo("#elsewhere");
  await goTo("#t-t1");
  await advance(NOTICE_AFTER_MS * 2);
  expect(noticeCount()).toBe(0);
});

test("See chats goes through the app's own router to the activity page", async () => {
  await act(async () => store.apply(strained));
  await advance(NOTICE_AFTER_MS);
  const link = find(dom.container, "A", "See chats");
  expect(propsOf(link).href).toBe(SEE_CHATS_HREF);
  await goTo(propsOf(link).href);
  expect(text()).toContain("activity page");
});
