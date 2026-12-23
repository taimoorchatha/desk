// Taking over the agent's browser in the Browser panel (GitHub issue #109):
// the owner's clicks, keys and addresses become guarded POSTs, in order, and
// the page is still only ever a JPEG.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import type { BrowserView, StoredEvent } from "../../src/types.ts";
import "../../src/web/packages/index.ts";
import { inputSender, keyInput, pagePoint } from "../../src/web/packages/browser/control.tsx";
import { BrowserPanel } from "../../src/web/packages/browser/panel.tsx";
import { Slot } from "../../src/web/slots.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBD";

let cursor = 0;
function event(thread: string, type: string, data: unknown): StoredEvent {
  cursor += 1;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at: `${cursor}`.padStart(4, "0"), epoch: 0, data, cursor };
}
function storeWith(thread: string): Store {
  const store = createStore();
  store.apply({ type: "event", event: event(thread, "thread.created", { title: "T", model: "m", effort: "high", system: "s", workspace: "/w" }) });
  store.apply({ type: "event", event: event(thread, "tool.started", { executionId: "x", callId: "c1", name: "browser_navigate", input: {}, title: "open", kind: "other" }) });
  store.apply({ type: "synced", cursor: store.get().cursor });
  return store;
}
const view = (over: Partial<BrowserView> = {}): BrowserView => ({ jpeg: JPEG, tabs: [{ id: "t1", url: "https://example.com/<b>login</b>", title: "<script>" }], current: "t1", network: false, ...over });

const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function findAll(at: any, match: (node: any) => boolean, found: any[] = []): any[] {
  if (match(at)) found.push(at);
  for (const child of at.childNodes ?? []) findAll(child, match, found);
  return found;
}
const button = (root: any, text: string) => findAll(root, (node) => node.tagName === "button" && node.textContent === text)[0];
const byClass = (root: any, name: string) => findAll(root, (node) => node.attributes?.class === name)[0];

let posted: [string, unknown][] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  posted = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    posted.push([url, JSON.parse(String(init.body))]);
    return Response.json(url.endsWith("/watch") ? { open: true, network: false, owner: true } : { done: true });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function mounted(store: Store, thread: string, check: (container: any) => Promise<void>) {
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () =>
      root.render(
        <StoreContext.Provider value={store}>
          <BrowserPanel thread={thread} />
        </StoreContext.Provider>,
      ),
    );
    await check(dom.container);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
}

const shownAt = (width: number, height: number) => ({ getBoundingClientRect: () => ({ left: 100, top: 50, width, height }) });

test("Take over asks desk for the browser", async () => {
  const store = storeWith("a");
  await mounted(store, "a", async (container) => {
    await act(async () => props(button(container, "▸ Browser")).onClick());
    await act(async () => store.apply({ type: "live.browser", thread: "a", view: view() }));
    await act(async () => props(button(container, "Take over")).onClick());
    expect(posted.map(([url]) => url)).toEqual(["/api/threads/a/browser/watch", "/api/threads/a/browser/take"]);
  });
});

test("a frame that says the owner has the browser opens the panel with the controls, and the page stays an image", async () => {
  const store = storeWith("b");
  await mounted(store, "b", async (container) => {
    expect(byClass(container, "browser-frame")).toBeUndefined();
    await act(async () => store.apply({ type: "live.browser", thread: "b", view: view({ owner: true }) }));
    const frame = byClass(container, "browser-frame");
    expect(findAll(frame, (node) => node.tagName === "img")[0].attributes.src).toBe(`data:image/jpeg;base64,${JPEG}`);
    expect(container.textContent).toContain("You have the browser.");
    const tags = new Set(findAll(container, (node) => node.tagName !== undefined).map((node) => node.tagName));
    expect([tags.has("a"), tags.has("script"), tags.has("b")]).toEqual([false, false, false]);

    // A frame shown at half size: its middle is the page's middle.
    await act(async () => props(frame).onClick({ clientX: 420, clientY: 250, currentTarget: shownAt(640, 400) }));
    const keys = [{ key: "h" }, { key: "Enter" }, { key: "Tab", shiftKey: true }, { key: "r", metaKey: true }, { key: "Shift" }];
    for (const key of keys) await act(async () => props(frame).onKeyDown({ shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, preventDefault() {}, stopPropagation() {}, ...key }));
    await act(async () => props(button(container, "↻")).onClick());
    const field = findAll(container, (node) => node.tagName === "input")[0];
    await act(async () => props(field).onChange({ target: { value: "example.com/login" } }));
    await act(async () => props(byClass(container, "browser-address")).onSubmit({ preventDefault() {} }));
    // A paste goes as one insert, cut at 10,000 characters.
    await act(async () => props(frame).onPaste({ clipboardData: { getData: () => "p".repeat(12_000) }, preventDefault() {} }));
    await Bun.sleep(10);
    expect(posted.slice(1)).toEqual([
      ["/api/threads/b/browser/input", { kind: "click", x: 640, y: 400 }],
      ["/api/threads/b/browser/input", { kind: "text", text: "h" }],
      ["/api/threads/b/browser/input", { kind: "key", key: "Enter" }],
      ["/api/threads/b/browser/input", { kind: "key", key: "Shift+Tab" }],
      ["/api/threads/b/browser/input", { kind: "go", go: "reload" }],
      ["/api/threads/b/browser/input", { kind: "open", url: "https://example.com/login" }],
      ["/api/threads/b/browser/input", { kind: "paste", text: "p".repeat(10_000) }],
    ]);

    await act(async () => props(button(container, "Hand back")).onClick());
    expect(posted.at(-1)).toEqual(["/api/threads/b/browser/hand-back", {}]);
    expect(byClass(container, "browser-frame")).toBeUndefined();
    expect(button(container, "Take over")).toBeDefined();
  });
});

test("inputs go one at a time and in order; letters typed meanwhile go together", async () => {
  const bodies: unknown[] = [];
  let release = () => {};
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    await new Promise<void>((resolve) => (release = resolve));
    return Response.json({ done: true });
  }) as typeof fetch;
  const errors: (string | null)[] = [];
  const send = inputSender("c", (error) => errors.push(error));
  for (const text of ["p", "a", "s", "s"]) send({ kind: "text", text });
  send({ kind: "wheel", dx: 0, dy: 100 });
  send({ kind: "wheel", dx: 0, dy: 50 });
  send({ kind: "key", key: "Enter" });
  for (let turn = 0; turn < 4; turn++) {
    await Bun.sleep(5);
    release();
  }
  await Bun.sleep(5);
  expect(bodies).toEqual([
    { kind: "text", text: "p" },
    { kind: "text", text: "ass" },
    { kind: "wheel", dx: 0, dy: 150 },
    { kind: "key", key: "Enter" },
  ]);
  expect(errors).toEqual([null, null, null, null]);
});

test("a click maps to the page's own pixels, and shortcuts stay the owner's", () => {
  expect(pagePoint({ clientX: 100, clientY: 50, currentTarget: shownAt(640, 400) } as never)).toEqual({ x: 0, y: 0 });
  expect(pagePoint({ clientX: 9_000, clientY: 9_000, currentTarget: shownAt(640, 400) } as never)).toEqual({ x: 1279, y: 799 });
  const key = (over: object) => keyInput({ key: "", shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...over });
  expect(key({ key: "é" })).toEqual({ kind: "text", text: "é" });
  expect(key({ key: " " })).toEqual({ kind: "text", text: " " });
  expect(key({ key: "Backspace" })).toEqual({ kind: "key", key: "Backspace" });
  expect(key({ key: "c", ctrlKey: true })).toBeUndefined();
  expect(key({ key: "F5" })).toBeUndefined();
});

test("characters a layout types with Option on a Mac, or AltGr elsewhere, reach the page; Cmd and Ctrl chords don't", () => {
  const press = (over: object, isMac: boolean) => keyInput({ key: "", shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...over }, isMac);
  // A German Mac: Option+L is @, Option+5 is [, Option+7 is |.
  for (const key of ["@", "[", "|", "{", "€", "~"]) expect(press({ key, altKey: true }, true)).toEqual({ kind: "text", text: key });
  expect(press({ key: "@", altKey: true, metaKey: true }, true)).toBeUndefined();
  expect(press({ key: "@", altKey: true, ctrlKey: true }, true)).toBeUndefined();
  expect(press({ key: "Backspace", altKey: true }, true)).toBeUndefined();
  // Windows reports AltGr as Ctrl and Alt; Linux as the AltGraph modifier.
  expect(press({ key: "@", altKey: true, ctrlKey: true }, false)).toEqual({ kind: "text", text: "@" });
  expect(press({ key: "€", getModifierState: (name: "AltGraph") => name === "AltGraph" }, false)).toEqual({ kind: "text", text: "€" });
  expect(press({ key: "f", altKey: true }, false)).toBeUndefined();
  expect(press({ key: "c", ctrlKey: true }, false)).toBeUndefined();
});

// ---------- The agent's ask ----------

const ASKED = { executionId: "x", callId: "c9", askId: "k1", tool: "browser_take_over", reason: "The agent asks you to take over its browser.", summary: "Sign in <b>here</b>, then hand back", asks: [], once: true };

async function mountedAsk(events: StoredEvent[], check: (container: any) => Promise<void>) {
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<Slot name="message.renderer" keyedBy="perm.asked" props={{ event: events[0], events }} />));
    await check(dom.container);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
}

test("the agent's ask shows one card, with Take over: it takes the browser, then answers the ask", async () => {
  const ask = event("d", "perm.asked", ASKED);
  await mountedAsk([ask], async (container) => {
    expect(findAll(container, (node) => node.attributes?.class === "msg approval")).toHaveLength(1);
    expect(button(container, "Allow once")).toBeUndefined();
    expect(container.textContent).toContain("Sign in <b>here</b>, then hand back");
    expect(findAll(container, (node) => node.tagName === "b")).toEqual([]);
    await act(async () => props(button(container, "Take over")).onClick());
    expect(posted).toEqual([
      ["/api/threads/d/browser/take", {}],
      ["/api/threads/d/permissions/k1", { decision: "allow_once" }],
    ]);
  });
});

test("Not now denies the ask and takes nothing; an answered ask says what happened", async () => {
  const ask = event("e", "perm.asked", ASKED);
  await mountedAsk([ask], async (container) => {
    await act(async () => props(button(container, "Not now")).onClick());
    expect(posted).toEqual([["/api/threads/e/permissions/k1", { decision: "deny" }]]);
  });
  await mountedAsk([ask, event("e", "perm.answered", { askId: "k1", decision: "allow_once" })], async (container) => {
    expect(container.textContent).toContain("You took over the browser.");
    expect(props(button(container, "Take over")).disabled).toBe(true);
  });
});

test("letters typed meanwhile join only up to the 1,000 characters one typed input takes, and never join a paste", async () => {
  const bodies: { kind: string; text?: string }[] = [];
  let release = () => {};
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    await new Promise<void>((resolve) => (release = resolve));
    return Response.json({ done: true });
  }) as typeof fetch;
  const send = inputSender("d", () => {});
  send({ kind: "key", key: "Tab" });
  send({ kind: "text", text: "a".repeat(999) });
  send({ kind: "text", text: "b" });
  send({ kind: "text", text: "c" });
  send({ kind: "paste", text: "pasted" });
  send({ kind: "text", text: "d" });
  for (let turn = 0; turn < 6; turn++) {
    await Bun.sleep(5);
    release();
  }
  await Bun.sleep(5);
  expect(bodies.map((body) => [body.kind, body.text?.length])).toEqual([["key", undefined], ["text", 1_000], ["text", 1], ["paste", 6], ["text", 1]]);
});

test("Hand back sends one request however often it is clicked while that request is on its way", async () => {
  const store = storeWith("h");
  let answer = () => {};
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    posted.push([url, JSON.parse(String(init.body))]);
    if (url.endsWith("/hand-back")) await new Promise<void>((resolve) => (answer = resolve));
    return Response.json(url.endsWith("/watch") ? { open: true, network: false, owner: true } : { done: true });
  }) as typeof fetch;
  await mounted(store, "h", async (container) => {
    await act(async () => store.apply({ type: "live.browser", thread: "h", view: view({ owner: true }) }));
    await act(async () => props(button(container, "Hand back")).onClick());
    expect(props(button(container, "Hand back")).disabled).toBe(true);
    await act(async () => props(button(container, "Hand back")).onClick());
    await act(async () => answer());
    expect(posted.filter(([url]) => url.endsWith("/hand-back"))).toHaveLength(1);
  });
});
