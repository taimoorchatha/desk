// Browser notifications (issue #140): asked for only the first time a chat
// needs the owner while desk's tab is hidden, never on load and never again
// after a refusal; shown only for a live need or a finished chat the owner
// asked to hear about, one per chat, replaced and closed; and a Settings
// switch that is on once the browser allows them.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import type { StoredEvent } from "../../src/types.ts";
import { NeedsYouNotifier, NotificationsSection } from "../../src/web/packages/needs-you/notify.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { childOf, created, event, find, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

const saved = new Map<string, string>();
type Shown = { title: string; body?: string; tag?: string; closed: boolean };
let shown: Shown[] = [];
let permission: NotificationPermission = "default";
let answer: NotificationPermission = "granted";
let asked = 0;
let dom: ReturnType<typeof installDom>;
let root: any;

beforeEach(() => {
  saved.clear();
  shown = [];
  permission = "default";
  answer = "granted";
  asked = 0;
  (globalThis as any).localStorage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  };
  (globalThis as any).Notification = class {
    record: Shown;
    static get permission() {
      return permission;
    }
    static async requestPermission() {
      asked += 1;
      permission = answer;
      return answer;
    }
    constructor(title: string, options: { body?: string; tag?: string }) {
      this.record = { title, body: options.body, tag: options.tag, closed: false };
      shown.push(this.record);
    }
    close() {
      this.record.closed = true;
    }
  };
  dom = installDom();
  away(true);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  dom.uninstall();
  delete (globalThis as any).localStorage;
  delete (globalThis as any).Notification;
});

// hidden: desk's tab is in the background, and its window has no focus.
function away(hidden: boolean) {
  (globalThis as any).document.hidden = hidden;
  (globalThis as any).document.hasFocus = () => !hidden;
}
function storeWith(events: StoredEvent[]): Store {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  store.apply({ type: "synced", cursor: store.get().cursor });
  return store;
}
async function mount(store: Store, node: React.ReactNode) {
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () => root.render(<StoreContext.Provider value={store}>{node}</StoreContext.Provider>));
}
const notifier = (store: Store) => mount(store, <NeedsYouNotifier store={store} status={null} page={null} />);
const apply = (store: Store, ...events: StoredEvent[]) => act(async () => events.forEach((each) => store.apply({ type: "event", event: each })));
const needs = (thread: string, next: string) => event(thread, "needs.you", { need: "answer", next });

test("nothing is asked or shown for what a page load replays, and Settings asks nothing by being drawn", async () => {
  const store = storeWith([created("a", "Plan"), needs("a", "reply yes")]);
  await notifier(store);
  await mount(store, <NotificationsSection />);
  expect(asked).toBe(0);
  expect(shown).toEqual([]);
});

test("the first need while the tab is hidden asks the browser once; allowed, it shows that chat's need", async () => {
  const store = storeWith([created("a", "Plan"), created("b", "Pack")]);
  await notifier(store);
  await apply(store, needs("a", "reply yes to both"));
  expect(asked).toBe(1);
  expect(saved.get("desk.notify.asked")).toBe("1");
  expect(shown).toEqual([{ title: "Plan needs you", body: "reply yes to both", tag: "desk-a", closed: false }]);

  await apply(store, event("b", "perm.asked", { askId: "k1", tool: "run_command" }));
  expect(asked).toBe(1);
  expect(shown[1]).toEqual({ title: "Pack needs you", body: "Allow run_command?", tag: "desk-b", closed: false });
});

test("while the owner is looking at desk nothing is asked or shown", async () => {
  away(false);
  const store = storeWith([created("a", "Plan")]);
  await notifier(store);
  await apply(store, needs("a", "reply yes"));
  expect(asked).toBe(0);
  expect(shown).toEqual([]);
});

test("after a refusal desk never asks again, and Settings says how to allow it in the browser", async () => {
  answer = "denied";
  const store = storeWith([created("a", "Plan"), created("b", "Pack")]);
  await notifier(store);
  await apply(store, needs("a", "reply yes"));
  await apply(store, needs("b", "pick a bag"));
  expect(asked).toBe(1);
  expect(shown).toEqual([]);

  await act(async () => root.unmount());
  await mount(store, <NotificationsSection />);
  const box = find(dom.container, (node) => node.tagName === "input");
  expect(reactProps(box).disabled).toBe(true);
  expect(dom.container.textContent).toContain("allow notifications for this site in the browser's site settings");
});

test("a dismissed ask isn't asked again by the next need either", async () => {
  answer = "default";
  const store = storeWith([created("a", "Plan"), created("b", "Pack")]);
  await notifier(store);
  await apply(store, needs("a", "reply yes"));
  await apply(store, needs("b", "pick a bag"));
  expect(asked).toBe(1);
});

test("one notification per chat per need: other events add none, a new need replaces it, and the owner's reply closes it", async () => {
  permission = "granted";
  const store = storeWith([created("a", "Plan")]);
  await notifier(store);
  await apply(store, needs("a", "reply yes"));
  await apply(store, event("a", "execution.ended", { executionId: "x", outcome: "done" }));
  expect(shown).toHaveLength(1);

  await apply(store, needs("a", "now pick a date"));
  expect(shown.map((each) => [each.body, each.tag])).toEqual([["reply yes", "desk-a"], ["now pick a date", "desk-a"]]);

  await apply(store, event("a", "msg.user", { text: "Friday", clientId: "m1" }));
  expect(shown[1]!.closed).toBe(true);
  expect(asked).toBe(0);
});

test("a chat alerts once per absence: toggling its need makes no new alerts until the owner is back", async () => {
  permission = "granted";
  const store = storeWith([created("a", "Plan"), created("b", "Pack")]);
  await notifier(store);
  for (let i = 0; i < 10; i++) {
    await apply(store, needs("a", `ping ${i}`));
    await apply(store, event("a", "needs.you", { need: "none" }));
  }
  expect(shown.map((each) => each.body)).toEqual(["ping 0"]);

  // Back at desk, then away again: the chat may alert once more.
  away(false);
  await apply(store, event("b", "msg.user", { text: "hello", clientId: "m1" }));
  away(true);
  await apply(store, needs("a", "ping again"));
  expect(shown.map((each) => each.body)).toEqual(["ping 0", "ping again"]);
});

test("the Settings switch is on once the browser allows them, and turned off nothing shows", async () => {
  permission = "granted";
  const store = storeWith([created("a", "Plan")]);
  await mount(store, <NotificationsSection />);
  const box = () => find(dom.container, (node) => node.tagName === "input");
  expect(reactProps(box()).checked).toBe(true);
  await act(async () => reactProps(box()).onChange({ target: { checked: false } }));
  expect(saved.get("desk.notify.off")).toBe("1");
  expect(reactProps(box()).checked).toBe(false);

  await act(async () => root.unmount());
  await notifier(store);
  await apply(store, needs("a", "reply yes"));
  expect(shown).toEqual([]);
});

test("a finished chat the owner asked to hear about notifies live, but never asks the browser", async () => {
  const triaged = (extra: object) => event("p1", "child.triaged", { child: "p2", task: "t1", by: "worker", ...extra });
  const store = storeWith([created("p1", "Parent"), created("p2", "Fix the upload test", childOf("p1", "model")), triaged({ choice: "notify", reason: "old" })]);
  await notifier(store);
  await apply(store, triaged({ choice: "notify", reason: "tests pass" }));
  expect(asked).toBe(0);
  expect(shown).toEqual([]);

  permission = "granted";
  await apply(store, triaged({ choice: "note" }));
  await apply(store, triaged({ choice: "notify", reason: "tests pass" }));
  expect(shown).toEqual([{ title: "Fix the upload test finished — tests pass", body: "", tag: "desk-p2", closed: false }]);
});

test("a need that arrives while the tab is hidden, where no frame runs, still notifies", async () => {
  const frames: (() => void)[] = [];
  (globalThis as any).requestAnimationFrame = (fn: () => void) => frames.push(fn);
  try {
    permission = "granted";
    const store = storeWith([created("h1", "Plan")]);
    await notifier(store);
    store.apply({ type: "event", event: needs("h1", "reply yes") });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(frames.length).toBeGreaterThan(0);
    expect(shown.map((each) => each.title)).toEqual(["Plan needs you"]);
  } finally {
    delete (globalThis as any).requestAnimationFrame;
  }
});
