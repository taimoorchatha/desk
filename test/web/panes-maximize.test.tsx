import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { App } from "../../src/web/app.tsx";
import { attachShell } from "../../src/web/packages/panes/keys.ts";
import { activeKey, EMPTY_LAYOUT, openAt, openBeside, openThread, selectThread, type Layout } from "../../src/web/packages/panes/layout.ts";
import { expand } from "../../src/web/packages/panes/list.ts";
import { createStore, openThreadFrom, type Store } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(thread: string, type: string, data: unknown): StoredEvent {
  cursor += 1;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at: `${cursor}`, epoch: 0, data, cursor };
}

// A browser tab's history and location, as the shell and the list see them.
// Back and Forward move later, as a browser's do, then fire popstate, and
// hashchange too when the hash differs. Setting the hash pushes an entry and
// fires hashchange, as the shell does when it follows the focused chat.
let entries: { state: unknown; url: string }[] = [];
let at = 0;
const hashOf = (url: string) => (url.includes("#") ? url.slice(url.indexOf("#")) : "");
function go(step: number) {
  queueMicrotask(() => {
    const before = hashOf(entries[at]!.url);
    at += step;
    window.dispatchEvent(new Event("popstate"));
    if (hashOf(entries[at]!.url) !== before) window.dispatchEvent(new Event("hashchange"));
  });
}
const fakeHistory = {
  get state() {
    return entries[at]!.state;
  },
  pushState(state: unknown, _title: string, url?: string) {
    entries = [...entries.slice(0, at + 1), { state, url: url ?? entries[at]!.url }];
    at += 1;
  },
  replaceState(state: unknown, _title: string, url?: string) {
    entries[at] = { state, url: url ?? entries[at]!.url };
  },
  back: () => go(-1),
  forward: () => go(1),
};
const fakeLocation = {
  pathname: "/",
  search: "",
  get hash() {
    return hashOf(entries[at]!.url);
  },
  set hash(value: string) {
    fakeHistory.pushState(null, "", `/${value}`);
    queueMicrotask(() => window.dispatchEvent(new Event("hashchange")));
  },
};

const saved = new Map<string, string>();
const posted: string[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  posted.length = 0;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") posted.push(url);
    return new Response("{}", { status: url === "/api/status" ? 500 : 200 });
  }) as unknown as typeof fetch;
  saved.clear();
  // twoPanes() focuses t3, so the page is already at its chat.
  entries = [{ state: null, url: "/#t-t3" }];
  at = 0;
  (globalThis as any).matchMedia = (query: string) => ({ matches: query === "(max-width: 699px)", addEventListener() {}, removeEventListener() {} });
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  (globalThis as any).location = fakeLocation;
  (globalThis as any).history = fakeHistory;
});
afterEach(() => {
  attachShell(null);
  globalThis.fetch = realFetch;
  delete (globalThis as any).location;
  delete (globalThis as any).history;
  delete (globalThis as any).localStorage;
  delete (globalThis as any).matchMedia;
});

function storeWith(...threads: string[]): Store {
  const store = createStore();
  for (const thread of threads) store.apply({ type: "event", event: event(thread, "thread.created", { title: `Title ${thread}`, model: "m", effort: "medium", system: "s" }) });
  store.apply({ type: "synced", cursor });
  return store;
}

// row(t1 | t2, t3), with t3 focused and expanded.
function twoPanes(): Layout {
  const split = openBeside(openThread(EMPTY_LAYOUT, "t1"), "t2");
  return openAt(split, "t3", split.focused, "middle");
}

function find(root: any, match: (node: any) => boolean): any[] {
  const found: any[] = [];
  const walk = (node: any) => {
    if (match(node)) found.push(node);
    node.childNodes?.forEach(walk);
  };
  walk(root);
  return found;
}
const propsOf = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
const row = (root: any, key: string) => find(root, (node) => node.attributes?.["data-row"] === key)[0];
const labelled = (root: any, label: string) => find(root, (node) => node.attributes?.["aria-label"] === label)[0];
const saying = (root: any, words: string) => find(root, (node) => node.tagName === "button" && node.textContent === words)[0];
const toggleOf = (root: any, key: string) => find(row(root, key), (node) => node.attributes?.class === "row-toggle")[0];
const isMaximized = (root: any, key: string) => row(root, key).attributes.class.includes("maximized");
const click = (node: any) => act(async () => propsOf(node).onClick());
const savedLayout = (): Layout => JSON.parse(saved.get("desk.panes")!);
const back = () => act(async () => fakeHistory.back());

async function mounted(layout: Layout, store: Store, check: (container: any, page: any) => Promise<void>) {
  saved.set("desk.panes", JSON.stringify(layout));
  const dom = installDom();
  (document as any).querySelector = () => null;
  const element = Object.getPrototypeOf(dom.container);
  element.getBoundingClientRect = () => ({ top: 0, bottom: 0 });
  // Enough of querySelector for the row to find its composer.
  element.querySelector = function (this: any, tag: string) {
    return find(this, (node) => node.tagName === tag)[0] ?? null;
  };
  // The app sits in a page beside other parts, as #root does in <body>.
  const page = dom.container;
  const beside = document.createElement("div");
  const root = document.createElement("div");
  page.appendChild(beside);
  page.appendChild(root);
  try {
    const { createRoot } = await import("react-dom/client");
    const reactRoot = createRoot(root);
    await act(async () => reactRoot.render(<App store={store} />));
    await check(root, { page, beside });
    await act(async () => reactRoot.unmount());
  } finally {
    delete element.getBoundingClientRect;
    delete element.querySelector;
    dom.uninstall();
  }
}

test("⤢ fills the screen with one row and pushes one history entry; Back pops it and puts the caret on the row's header", async () => {
  const layout = twoPanes();
  await mounted(layout, storeWith("t1", "t2", "t3"), async (container) => {
    expect(labelled(container, "Maximize Title t1")).toBeUndefined();
    await click(labelled(container, "Maximize Title t3"));
    expect(isMaximized(container, "t3")).toBe(true);
    expect(entries).toHaveLength(2);
    expect(at).toBe(1);
    expect(entries[1]).toEqual({ state: { deskListMaximized: "t3" }, url: "/#t-t3" });
    expect(find(container, (node) => node.attributes?.class === "list-frame maximized")).toHaveLength(1);
    // The others stay mounted, so drafts and scroll survive.
    expect(row(container, "t1")).toBeDefined();
    await back();
    expect(at).toBe(0);
    expect(isMaximized(container, "t3")).toBe(false);
    expect(document.activeElement).toBe(toggleOf(container, "t3"));
    expect(savedLayout()).toEqual(layout);
  });
});

test("‹ All goes back to the list and pops the entry, so Back never lands on a dead one", async () => {
  await mounted(twoPanes(), storeWith("t1", "t2", "t3"), async (container) => {
    await click(labelled(container, "Maximize Title t3"));
    const allButton = labelled(container, "Back to the list");
    expect(allButton.textContent).toBe("‹ All");
    await click(allButton);
    expect(isMaximized(container, "t3")).toBe(false);
    expect(at).toBe(0);
    expect(document.activeElement).toBe(toggleOf(container, "t3"));
  });
});

test("maximizing moves the caret to the row's composer, and only one row is maximized at a time", async () => {
  const layout = twoPanes();
  await mounted(layout, storeWith("t1", "t2", "t3"), async (container) => {
    await click(toggleOf(container, "t1"));
    await click(labelled(container, "Maximize Title t1"));
    expect(document.activeElement).toBe(find(row(container, "t1"), (node) => node.tagName === "textarea")[0]);
    // The ⋯ menu's Maximize on another row replaces the maximized one, and the mark with it.
    await click(saying(row(container, "t2"), "Maximize"));
    expect(isMaximized(container, "t2")).toBe(true);
    expect(isMaximized(container, "t1")).toBe(false);
    expect(entries.filter((entry) => entry.state !== null)).toEqual([{ state: { deskListMaximized: "t2" }, url: "/#t-t2" }]);
    expect(savedLayout()).toEqual(selectThread(layout, "t2"));
    await click(saying(row(container, "t2"), "Restore"));
    expect(isMaximized(container, "t2")).toBe(false);
    expect(entries[at]).toEqual({ state: null, url: "/#t-t2" });
    expect(activeKey(savedLayout())).toBe("t2");
  });
});

const tabsOf = (layout: Layout): string[] => JSON.stringify(layout.root).match(/"thread":"[^"]+"/g)!.map((each) => each.slice(10, -1));

test("closing the maximized row closes it: its mark is cleared in place, not popped under the shell's next URL", async () => {
  await mounted(twoPanes(), storeWith("t1", "t2", "t3"), async (container) => {
    await click(labelled(container, "Maximize Title t3"));
    await click(saying(row(container, "t3"), "Close"));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(tabsOf(savedLayout())).toEqual(["t1", "t2"]);
    expect(row(container, "t3")).toBeUndefined();
    expect(entries.every((entry) => entry.state === null)).toBe(true);
    expect(fakeLocation.hash).toBe("#t-t2");
  });
});

test("a chat shown in place in the maximized row's tab (/fork, the branch switcher) stays maximized, with no extra tab", async () => {
  await mounted(twoPanes(), storeWith("t1", "t2", "t3", "t4"), async (container) => {
    await click(labelled(container, "Maximize Title t3"));
    await act(async () => openThreadFrom({ from: "t3", thread: "t4", beside: false }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(tabsOf(savedLayout())).toEqual(["t1", "t2", "t4"]);
    expect(isMaximized(container, "t4")).toBe(true);
    expect(entries[at]).toEqual({ state: { deskListMaximized: "t4" }, url: "/#t-t4" });
    // Back goes to the list with the new chat in the tab, not to the one it replaced.
    await back();
    expect(isMaximized(container, "t4")).toBe(false);
    expect(tabsOf(savedLayout())).toEqual(["t1", "t2", "t4"]);
    expect(activeKey(savedLayout())).toBe("t4");
  });
});

test("Back from a row maximized from the ⋯ menu, not the focused one, leaves the list where it was and that row focused", async () => {
  await mounted(twoPanes(), storeWith("t1", "t2", "t3"), async (container) => {
    const area = find(container, (node) => node.attributes?.class === "list-area")[0];
    area.scrollTop = 300;
    // Bringing a row into view moves the list, as a browser does.
    for (const key of ["t1", "t2", "t3"]) row(container, key).scrollIntoView = () => void (area.scrollTop = 60);
    await click(saying(row(container, "t1"), "Maximize"));
    expect(entries.map((entry) => entry.url)).toEqual(["/#t-t3", "/#t-t1", "/#t-t1"]);
    await back();
    expect(isMaximized(container, "t1")).toBe(false);
    expect(area.scrollTop).toBe(300);
    expect(activeKey(savedLayout())).toBe("t1");
    expect(fakeLocation.hash).toBe("#t-t1");
  });
});

test("Forward onto a maximized entry after its row was folded shows the row's chat and composer", async () => {
  await mounted(twoPanes(), storeWith("t1", "t2", "t3"), async (container) => {
    await click(labelled(container, "Maximize Title t3"));
    await click(labelled(container, "Back to the list"));
    await click(toggleOf(container, "t3"));
    expect(find(row(container, "t3"), (node) => node.attributes?.role === "region")).toHaveLength(0);
    await act(async () => fakeHistory.forward());
    expect(isMaximized(container, "t3")).toBe(true);
    const box = find(row(container, "t3"), (node) => node.attributes?.role === "region")[0];
    expect(find(box, (node) => node.tagName === "textarea")).toHaveLength(1);
  });
});

test("expanding a fourth row never folds the maximized one", () => {
  const list = { expanded: ["a", "b", "c"], maximized: "a", seen: {} };
  expect(expand(list, "d").expanded).toEqual(["a", "c", "d"]);
  expect(expand({ ...list, maximized: null }, "d").expanded).toEqual(["b", "c", "d"]);
});

test("everything but the maximized row is inert, and all of it comes back", async () => {
  await mounted(twoPanes(), storeWith("t1", "t2", "t3"), async (container, { beside }) => {
    const sidebar = labelled(container, "Threads");
    beside.inert = false;
    const alreadyInert = document.createElement("div");
    alreadyInert.inert = true;
    (beside.parentNode as any).appendChild(alreadyInert);
    await click(labelled(container, "Maximize Title t3"));
    expect(row(container, "t3").inert).toBeUndefined();
    expect([row(container, "t1").inert, row(container, "t2").inert, beside.inert]).toEqual([true, true, true]);
    expect(sidebar.inert).toBe(true);
    await back();
    expect([row(container, "t1").inert, row(container, "t2").inert, beside.inert, sidebar.inert]).toEqual([false, false, false, false]);
    expect(alreadyInert.inert).toBe(true);
  });
});

test("the list's scroll comes back, and '! 1 other needs you' goes back to the list at that row", async () => {
  const store = storeWith("t1", "t2", "t3");
  const ask = { executionId: "x", callId: "c", askId: "k", tool: "run_command", reason: "r", summary: "ls", asks: [] };
  await mounted(twoPanes(), store, async (container) => {
    const area = find(container, (node) => node.attributes?.class === "list-area")[0];
    area.scrollTop = 300;
    await click(labelled(container, "Maximize Title t3"));
    area.scrollTop = 0;
    let revealed = "";
    row(container, "t1").scrollIntoView = () => void (revealed = "t1");
    await act(async () => store.apply({ type: "event", event: event("t1", "perm.asked", ask) }));
    const others = find(row(container, "t3"), (node) => node.attributes?.class === "row-others")[0];
    expect(others.textContent).toBe("! 1 other needs you");
    await click(others);
    expect(isMaximized(container, "t3")).toBe(false);
    expect(area.scrollTop).toBe(300);
    expect(revealed).toBe("t1");
    expect(at).toBe(0);
  });
});

test("after ‹ All, a row that came to need you while another was maximized shows the chip when it's off screen", async () => {
  const store = storeWith("t1", "t2", "t3");
  const ask = { executionId: "x", callId: "c", askId: "k", tool: "run_command", reason: "r", summary: "ls", asks: [] };
  await mounted(twoPanes(), store, async (container) => {
    const area = find(container, (node) => node.attributes?.class === "list-area")[0];
    area.getBoundingClientRect = () => ({ top: 0, bottom: 500 });
    // With t3 out of the list's flow, t1 sits on screen; back in the flow, t3 pushes it below.
    let t1Top = 100;
    row(container, "t1").getBoundingClientRect = () => ({ top: t1Top, bottom: t1Top + 44 });
    await click(labelled(container, "Maximize Title t3"));
    await act(async () => store.apply({ type: "event", event: event("t1", "perm.asked", ask) }));
    t1Top = 900;
    await click(labelled(container, "Back to the list"));
    const chip = find(container, (node) => node.attributes?.class === "needs-chip")[0];
    expect(chip?.textContent).toBe("! 1 needs you");
  });
});

test("the core's banners stay in sight and usable above a maximized row", async () => {
  await mounted(twoPanes(), storeWith("t1", "t2", "t3"), async (container) => {
    // Where app.tsx's banners render: in main.chat, above the list.
    const main = find(container, (node) => node.tagName === "main")[0];
    const banner = document.createElement("div");
    banner.className = "banner danger";
    main.insertBefore(banner, main.firstChild);
    await click(labelled(container, "Maximize Title t3"));
    expect(banner.inert).toBeFalsy();
    await back();
    expect(banner.inert).toBeFalsy();
  });
  // The chat area, banners first, is what sits on the visible viewport; the row fills the list's frame under them.
  const list = await Bun.file(new URL("../../src/web/packages/panes/list.css", import.meta.url)).text();
  const area = list.match(/main\.chat:has\(> \.list-frame\.maximized\) \{([^}]*)\}/)![1]!;
  expect(area).toContain("position: fixed");
  expect(area).toContain("top: var(--vv-top, 0px)");
  expect(area).toContain("height: var(--vv-height, 100dvh)");
  const maximized = list.match(/\.list-row\.maximized \{([^}]*)\}/)![1]!;
  expect(maximized).toContain("position: absolute; inset: 0");
});

test("the maximized header has Stop while the chat replies", async () => {
  const store = storeWith("t1", "t2", "t3");
  await mounted(twoPanes(), store, async (container) => {
    await click(labelled(container, "Maximize Title t3"));
    const stop = () => find(row(container, "t3"), (node) => node.attributes?.class === "row-stop")[0];
    expect(stop()).toBeUndefined();
    await act(async () => store.apply({ type: "event", event: event("t3", "execution.started", { executionId: "x" }) }));
    await click(stop());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(posted).toContain("/api/threads/t3/stop");
  });
});

test("a reload keeps the maximized row only in the browser tab whose history marks it", async () => {
  saved.set("desk.list", JSON.stringify({ expanded: ["t3"], maximized: "t3", seen: {} }));
  await mounted(twoPanes(), storeWith("t1", "t2", "t3"), async (container) => {
    expect(isMaximized(container, "t3")).toBe(false);
  });
  entries = [{ state: null, url: "/#t-t3" }, { state: { deskListMaximized: "t2" }, url: "/#t-t2" }];
  at = 1;
  await mounted(twoPanes(), storeWith("t1", "t2", "t3"), async (container) => {
    expect(isMaximized(container, "t2")).toBe(true);
    expect(entries).toHaveLength(2);
  });
});

test("on a touch screen, focusing an expanded row's composer maximizes it; with a mouse it doesn't", async () => {
  let coarse = false;
  (globalThis as any).matchMedia = (query: string) => {
    const matches = query === "(max-width: 699px)" || (query === "(pointer: coarse)" && coarse);
    return { matches, addEventListener() {}, removeEventListener() {} };
  };
  await mounted(twoPanes(), storeWith("t1", "t2", "t3"), async (container) => {
    const box = find(row(container, "t3"), (node) => node.attributes?.role === "region")[0];
    const composer = find(box, (node) => node.tagName === "textarea")[0];
    await act(async () => propsOf(box).onFocus({ target: composer }));
    expect(isMaximized(container, "t3")).toBe(false);
    coarse = true;
    // Focus that isn't typing, such as a message's ⋯, leaves the row where it is.
    await act(async () => propsOf(box).onFocus({ target: document.createElement("button") }));
    expect(isMaximized(container, "t3")).toBe(false);
    await act(async () => propsOf(box).onFocus({ target: composer }));
    expect(isMaximized(container, "t3")).toBe(true);
    expect(entries).toHaveLength(2);
  });
});

test("while a row is maximized the page knows the visible viewport's top and height, and forgets them after", async () => {
  const listeners = new Map<string, () => void>();
  const view = { offsetTop: 0, height: 800, addEventListener: (name: string, on: () => void) => listeners.set(name, on), removeEventListener: (name: string) => listeners.delete(name) };
  (globalThis as any).visualViewport = view;
  try {
    await mounted(twoPanes(), storeWith("t1", "t2", "t3"), async (container) => {
      const style = document.documentElement.style as any;
      expect(style["--vv-height"]).toBeUndefined();
      await click(labelled(container, "Maximize Title t3"));
      expect([style["--vv-top"], style["--vv-height"]]).toEqual(["0px", "800px"]);
      // The iOS keyboard opens: the visible part shrinks and scrolls.
      view.offsetTop = 120;
      view.height = 420;
      listeners.get("resize")!();
      expect([style["--vv-top"], style["--vv-height"]]).toEqual(["120px", "420px"]);
      await back();
      expect(style["--vv-height"]).toBeUndefined();
      expect(listeners.size).toBe(0);
    });
  } finally {
    delete (globalThis as any).visualViewport;
  }
});

test("the page reports safe areas, the maximized row keeps clear of them and follows the visible viewport, and touch fields are 16 px", async () => {
  const read = (path: string) => Bun.file(new URL(`../../src/web/${path}`, import.meta.url)).text();
  const html = await read("index.html");
  expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">');
  const list = await read("packages/panes/list.css");
  expect(list).toMatch(/main\.chat:has\(> \.list-frame\.maximized\) \{[^}]*padding-top: env\(safe-area-inset-top\)/);
  expect(list).toMatch(/\.list-row\.maximized \.composer \{[^}]*env\(safe-area-inset-bottom\)/);
  expect(list).toMatch(/\.list-row\.maximized \.terminal-touch-keys \{[^}]*env\(safe-area-inset-bottom\)/);
  const styles = await read("styles.css");
  expect(styles).toMatch(/@media \(pointer: coarse\) \{\s*input, textarea, select \{ font-size: 16px !important; \}\s*\}/);
});
