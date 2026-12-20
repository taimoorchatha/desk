// The agent's browser in the UI (docs/spec/browser.md, BR10a): a screenshot is
// an image from a data URL, the live view comes from live.browser frames, and
// nothing from the page is ever HTML or a link.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BrowserView, StoredEvent } from "../../src/types.ts";
import "../../src/web/packages/index.ts";
import { BrowserPanel } from "../../src/web/packages/browser/panel.tsx";
import { ScreenshotStep } from "../../src/web/packages/browser/screenshot.tsx";
import { Slot } from "../../src/web/slots.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBD";
const HOSTILE_TITLE = "<script>alert(1)</script>";
const HOSTILE_URL = "https://evil.example/<b>x</b>";

let cursor = 0;
function event(thread: string, type: string, data: unknown): StoredEvent {
  cursor += 1;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at: `${cursor}`.padStart(4, "0"), epoch: 0, data, cursor };
}
const created = (thread: string) => event(thread, "thread.created", { title: "T", model: "m", effort: "high", system: "s", workspace: "/w" });
const started = (thread: string, name: string) => event(thread, "tool.started", { executionId: "x", callId: `c${cursor}`, name, input: {}, title: name, kind: "read" });

function storeWith(events: StoredEvent[]): Store {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  store.apply({ type: "synced", cursor: store.get().cursor });
  return store;
}

const view = (over: Partial<BrowserView> = {}): BrowserView => ({
  jpeg: JPEG,
  tabs: [
    { id: "t1", url: HOSTILE_URL, title: HOSTILE_TITLE },
    { id: "t2", url: "https://example.com/", title: "Example" },
  ],
  current: "t1",
  network: false,
  ...over,
});

const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function findAll(at: any, match: (node: any) => boolean, found: any[] = []): any[] {
  if (match(at)) found.push(at);
  for (const child of at.childNodes ?? []) findAll(child, match, found);
  return found;
}
const button = (root: any, text: string) => findAll(root, (node) => node.tagName === "button" && node.textContent === text)[0];

const posted: string[] = [];
let watchAnswer = { open: true, network: false };
const realFetch = globalThis.fetch;
beforeEach(() => {
  posted.length = 0;
  watchAnswer = { open: true, network: false };
  globalThis.fetch = (async (url: string) => {
    posted.push(url);
    const body = url.endsWith("/watch") ? watchAnswer : { closed: true };
    return Response.json(body);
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
    const panel = (
      <StoreContext.Provider value={store}>
        <BrowserPanel thread={thread} />
      </StoreContext.Provider>
    );
    await act(async () => root.render(panel));
    await check(dom.container);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
}

// ---------- The store ----------

test("the store keeps each chat's last browser frame, and null once it closes", () => {
  const store = storeWith([created("a")]);
  let told = 0;
  store.subscribe("browser:a", () => told++);
  const frame = view();
  store.apply({ type: "live.browser", thread: "a", view: frame });
  expect(store.get().browsers.get("a")).toBe(frame);
  store.apply({ type: "live.browser", thread: "a", view: null });
  expect(store.get().browsers.get("a")).toBeNull();
  expect(store.get().browsers.has("b")).toBe(false);
  expect(told).toBe(2);
});

// ---------- Screenshots in the timeline ----------

const screenshot = (data: string, output = "A screenshot of the viewport (1280×800).") => ({
  started: { executionId: "x", callId: "c1", name: "browser_screenshot", input: {}, title: "screenshot", kind: "read" as const },
  ended: { executionId: "x", callId: "c1", status: "completed" as const, output, ms: 5, images: [{ mediaType: "image/jpeg" as const, data, width: 1280, height: 800 }] },
});

test("a screenshot renders as an <img> with a data:image/jpeg URL, and no HTML from the page appears", () => {
  const output = `A screenshot.\n\nTab t1: ${HOSTILE_TITLE} at ${HOSTILE_URL}`;
  const html = renderToStaticMarkup(<ScreenshotStep {...screenshot(JPEG, output)} />);
  expect(html).toContain(`<img src="data:image/jpeg;base64,${JPEG}"`);
  expect(html).not.toContain("<script>");
  expect(html).not.toContain("<b>");
  expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(html).not.toContain("<a ");
});

test("desk's packages draw browser_screenshot steps with the screenshot renderer", () => {
  const html = renderToStaticMarkup(<Slot name="tool.renderer" keyedBy="browser_screenshot" props={screenshot(JPEG)} />);
  expect(html).toContain(`<img src="data:image/jpeg;base64,${JPEG}"`);
});

test("image data that isn't base64 never reaches a URL", () => {
  const html = renderToStaticMarkup(<ScreenshotStep {...screenshot('x" onerror="alert(1)')} />);
  expect(html).not.toContain("<img");
  expect(html).toContain("couldn&#x27;t show this image");
});

test("clicking a screenshot shows it larger inside desk, and Close puts it back", async () => {
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<ScreenshotStep {...screenshot(JPEG)} />));
    const isLarge = () => findAll(dom.container, (node) => node.attributes?.role === "dialog").length === 1;
    expect(isLarge()).toBe(false);
    await act(async () => props(findAll(dom.container, (node) => node.attributes?.class === "browser-shot")[0]).onClick());
    expect(isLarge()).toBe(true);
    await act(async () => props(button(dom.container, "Close")).onClick({ stopPropagation() {} }));
    expect(isLarge()).toBe(false);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

// ---------- The Browser panel ----------

test("the panel shows only in a chat that has used the browser", () => {
  const html = (store: Store) =>
    renderToStaticMarkup(
      <StoreContext.Provider value={store}>
        <BrowserPanel thread="a" />
      </StoreContext.Provider>,
    );
  expect(html(storeWith([created("a"), started("a", "read_file")]))).toBe("");
  expect(html(storeWith([created("a"), started("a", "browser_navigate")]))).toContain("Browser");
});

test("opened, the panel watches the chat's browser and shows its frame, URL and tabs as text", async () => {
  const store = storeWith([created("a"), started("a", "browser_navigate")]);
  await mounted(store, "a", async (container) => {
    await act(async () => props(button(container, "▸ Browser")).onClick());
    expect(posted).toEqual(["/api/threads/a/browser/watch"]);
    expect(container.textContent).toContain("Waiting for the page…");
    await act(async () => store.apply({ type: "live.browser", thread: "a", view: view() }));
    const img = findAll(container, (node) => node.tagName === "img")[0];
    expect(img.attributes.src).toBe(`data:image/jpeg;base64,${JPEG}`);
    expect(container.textContent).toContain(HOSTILE_URL);
    expect(container.textContent).toContain(HOSTILE_TITLE);
    expect(container.textContent).toContain("network off");
    expect(button(container, "Copy")).toBeDefined();
    const tags = new Set(findAll(container, (node) => node.tagName !== undefined).map((node) => node.tagName));
    expect(tags.has("a")).toBe(false);
    expect(tags.has("script")).toBe(false);
    expect(tags.has("b")).toBe(false);
  });
});

test("Close asks desk to close the browser, and the panel says it closed", async () => {
  const store = storeWith([created("a"), started("a", "browser_screenshot")]);
  await mounted(store, "a", async (container) => {
    await act(async () => props(button(container, "▸ Browser")).onClick());
    await act(async () => store.apply({ type: "live.browser", thread: "a", view: view({ network: true }) }));
    expect(container.textContent).toContain("network on");
    await act(async () => props(button(container, "Close")).onClick());
    expect(posted).toEqual(["/api/threads/a/browser/watch", "/api/threads/a/browser/close"]);
    await act(async () => store.apply({ type: "live.browser", thread: "a", view: null }));
    expect(container.textContent).toContain("The browser closed.");
    expect(findAll(container, (node) => node.tagName === "img")).toEqual([]);
    expect(button(container, "Close")).toBeUndefined();
  });
});

// A frame held from a browser that closed while nobody watched isn't the page now.
test("with no browser open, the panel says so instead of showing an old frame", async () => {
  const store = storeWith([created("a"), started("a", "browser_navigate")]);
  store.apply({ type: "live.browser", thread: "a", view: view() });
  watchAnswer = { open: false, network: false };
  await mounted(store, "a", async (container) => {
    await act(async () => props(button(container, "▸ Browser")).onClick());
    expect(container.textContent).toContain("No browser is open in this chat.");
    expect(findAll(container, (node) => node.tagName === "img")).toEqual([]);
  });
});
