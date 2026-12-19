// The one-time strain notice (docs/spec/pool.md, "The notice"), on fake timers.
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { act } from "react";
import type { PoolState } from "../../src/types.ts";
import { NOTICE_AFTER_MS, NOTICE_QUIET_AFTER_DISMISS_MS, noticeText, PoolNotice } from "../../src/web/packages/pool/notice.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const calm: PoolState = { type: "pool.state", strain: "calm", reason: "", deskPercent: 18, totalPercent: 40, memoryPercent: 61, commands: 0, cores: {} };
const strained: PoolState = { ...calm, strain: "strained", reason: "memory nearly full", cores: { t1: 4, t2: 1.5, t3: 0.04 } };

function threadCreated(thread: string, title: string) {
  return { type: "event", event: { id: thread, cursor: Number(thread.slice(1)), thread, type: "thread.created", at: "2026-01-01T00:00:00Z", data: { title, model: "m", workspace: "/w" } } } as never;
}

let dom: ReturnType<typeof installDom>;
let root: any;
let store = createStore();

beforeEach(async () => {
  jest.useFakeTimers();
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  store = createStore();
  store.apply(threadCreated("t1", "Build the app"));
  store.apply(threadCreated("t2", "<b>Fix tests</b>"));
  store.apply({ type: "synced", cursor: 2 });
  store.apply(calm);
  await act(async () => root.render(<StoreContext.Provider value={store}><PoolNotice store={store} status={null as never} page={null} /></StoreContext.Provider>));
});
afterEach(async () => {
  await act(async () => root.unmount());
  dom.uninstall();
  jest.useRealTimers();
});

const text = () => dom.container.textContent as string;
const advance = (ms: number) => act(async () => jest.advanceTimersByTime(ms));
const apply = (frame: PoolState) => act(async () => store.apply(frame));

function findButton(node: any, label: string): any {
  if (node.nodeName === "BUTTON" && node.textContent === label) return node;
  for (const child of node.childNodes ?? []) {
    const found = findButton(child, label);
    if (found) return found;
  }
  return null;
}

async function clickDismiss() {
  const button = findButton(dom.container, "Dismiss");
  const props = button[Object.keys(button).find((key) => key.startsWith("__reactProps"))!];
  await act(async () => props.onClick());
}

test("nothing shows until the machine has been strained for 3 minutes, then it names the reason and the busiest chats", async () => {
  await apply(strained);
  await advance(NOTICE_AFTER_MS - 1000);
  expect(text()).toBe("");
  await advance(1000);
  expect(text()).toContain("strained for 3 minutes (memory nearly full)");
  expect(text()).toContain("Build the app, 4 cores; <b>Fix tests</b>, 2 cores");
  expect(text()).not.toContain("t3");
  expect(text()).toContain("See chats");
});

test("a new reason in the same spell doesn't restart the 3 minutes", async () => {
  await apply(strained);
  await advance(NOTICE_AFTER_MS - 1000);
  await apply({ ...strained, reason: "heat is heavy" });
  await advance(1000);
  expect(text()).toContain("heat is heavy");
});

test("Dismiss hides it, and it stays hidden for the rest of the spell", async () => {
  await apply(strained);
  await advance(NOTICE_AFTER_MS);
  await clickDismiss();
  expect(text()).toBe("");
  await apply({ ...strained, reason: "heat is heavy" });
  await advance(NOTICE_AFTER_MS * 2);
  expect(text()).toBe("");
});

test("a spell that ends before 3 minutes shows nothing, and the next spell gets its own notice", async () => {
  await apply(strained);
  await advance(NOTICE_AFTER_MS - 1000);
  await apply(calm);
  await advance(NOTICE_AFTER_MS);
  expect(text()).toBe("");
  await apply(strained);
  await advance(NOTICE_AFTER_MS);
  expect(text()).toContain("strained for 3 minutes");
});

test("the notice goes when the strain ends, and names no chat when none uses cores", async () => {
  await apply({ ...strained, cores: {} });
  await advance(NOTICE_AFTER_MS);
  expect(text()).toBe("This machine has been strained for 3 minutes (memory nearly full). See chats Dismiss");
  await apply(calm);
  expect(text()).toBe("");
  expect(noticeText({ ...calm, reason: "" }, [])).toBe("This machine has been strained for 3 minutes.");
});

test("after a dismissal a flapping signal brings no new notice for an hour, then a new spell shows one", async () => {
  await apply(strained);
  await advance(NOTICE_AFTER_MS);
  await clickDismiss();
  await apply(calm);
  await apply(strained);
  await advance(NOTICE_AFTER_MS);
  expect(text()).toBe("");
  await advance(NOTICE_QUIET_AFTER_DISMISS_MS);
  await apply(calm);
  await apply(strained);
  await advance(NOTICE_AFTER_MS);
  expect(text()).toContain("strained for 3 minutes");
});
