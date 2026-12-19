import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { tryConnect } from "../../src/web/packages/connect.tsx";
import { createStore, type Store } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

// The pane shell reads the window's width and clears the URL's hash while no
// chat is open; without these it would crash, and the page with it.
const realFetch = globalThis.fetch;
beforeEach(() => {
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  (globalThis as any).history = { replaceState() {} };
});
afterEach(() => {
  delete (globalThis as any).location;
  globalThis.fetch = realFetch;
  delete (globalThis as any).matchMedia;
  delete (globalThis as any).history;
});

// Answers every request with one response, and records what was posted.
function answerWith(response: () => Response) {
  const posted: { path: string; body: unknown }[] = [];
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.body) posted.push({ path, body: JSON.parse(String(init.body)) });
    return response();
  }) as any;
  return posted;
}

function renderAt(hash: string): string {
  (globalThis as any).location = { hash };
  return renderToStaticMarkup(<App store={createStore()} />);
}

test("#connect shows the connect screen with every way to get a model", () => {
  const html = renderAt("#connect");
  expect(html).toContain("<h1>Connect a model</h1>");
  expect(html).toContain('type="password"');
  expect(html).toContain("ant auth login");
  expect(html).toContain(">Check again</button>");
  expect(html).toContain("try the fake model</a>: its replies are canned");
  expect(html).toContain('href="https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers"');
});

test("a thread's hash still opens the thread, not a page", () => {
  const html = renderAt("#t-0193-abc");
  expect(html).not.toContain("Connect a model");
  expect(html).toContain('class="composer"');
});

test("a pasted key is posted for the anthropic provider and a refusal gives the API's reason", async () => {
  const posted = answerWith(() => Response.json({ error: "invalid x-api-key" }, { status: 400 }));
  expect(await tryConnect("/api/credentials", { provider: "anthropic", apiKey: "k" })).toBe("invalid x-api-key");
  expect(posted).toEqual([{ path: "/api/credentials", body: { provider: "anthropic", apiKey: "k" } }]);
});

test("a malformed request shows the server's text", async () => {
  answerWith(() => new Response("the key can't contain spaces", { status: 400 }));
  expect(await tryConnect("/api/credentials", {})).toBe("the key can't contain spaces");
});

test("a desk that can't be reached says so in a plain sentence", async () => {
  globalThis.fetch = (async () => {
    throw new TypeError("Failed to fetch");
  }) as unknown as typeof fetch;
  expect(await tryConnect("/api/credentials", { provider: "anthropic", apiKey: "k" })).toBe("Can't reach desk. Is it running?");
});

test("Check again that still finds no model says so; one that finds a model succeeds", async () => {
  const reason = "ANTHROPIC_API_KEY: no working credentials: 401 invalid x-api-key";
  answerWith(() => Response.json({ llm: "fake", provider: null, keySource: null, reason }));
  const problem = await tryConnect("/api/credentials/check", {});
  expect(problem).toContain("Still no working credentials");
  expect(problem).toContain(reason);
  answerWith(() => Response.json({ llm: "anthropic", provider: "anthropic", keySource: "ant-profile" }));
  expect(await tryConnect("/api/credentials/check", {})).toBeNull();
});

async function hashAfterStart(llm: string, hash: string): Promise<string> {
  answerWith(() => Response.json({ llm, defaultWorkspace: "/w" }));
  const location = { hash, pathname: "/", search: "" };
  (globalThis as any).location = location;
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => {
      root.render(<App store={createStore()} />);
    });
    // The shell drew its page, rather than its failure.
    expect(dom.container.textContent).toContain("New thread");
    expect(dom.container.textContent).not.toContain("failed:");
    await act(async () => {
      root.unmount();
    });
  } finally {
    dom.uninstall();
  }
  return location.hash;
}

test("opening desk with no working model goes to the connect screen", async () => {
  expect(await hashAfterStart("fake", "")).toBe("#connect");
});

test("a working model, or a link to another page, doesn't", async () => {
  expect(await hashAfterStart("anthropic", "")).toBe("");
  expect(await hashAfterStart("fake", "#elsewhere")).toBe("#elsewhere");
});

test("it does so even when the pane shell reopens a saved chat first", async () => {
  const layout = { root: { type: "leaf", id: "p1", tabs: [{ kind: "chat", thread: "t1" }], active: 0 }, main: "p1", focused: "p1" };
  const browser = { localStorage: { getItem: () => JSON.stringify(layout), setItem() {} } };
  Object.assign(globalThis, browser);
  try {
    expect(await hashAfterStart("fake", "")).toBe("#connect");
  } finally {
    for (const name of Object.keys(browser)) delete (globalThis as any)[name];
  }
});

// Renders the whole page on a working model, so the only banners are the
// connection's and the dev restart's, and hands back a way to read its text.
async function renderDesk(store: Store, run: (text: () => string) => Promise<void>) {
  answerWith(() => Response.json({ llm: "anthropic", defaultWorkspace: "/w" }));
  (globalThis as any).location = { hash: "", pathname: "/", search: "" };
  const dom = installDom();
  jest.useFakeTimers();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<App store={store} />));
    await run(() => dom.container.textContent);
    await act(async () => root.unmount());
  } finally {
    jest.useRealTimers();
    dom.uninstall();
  }
}

const advance = (ms: number) => act(async () => jest.advanceTimersByTime(ms));
const change = (fn: () => void) => act(async () => fn());

test("a lost connection shows Reconnecting after 1 s, and syncing again takes it away", async () => {
  const store = createStore();
  store.apply({ type: "synced", cursor: 0 });
  await renderDesk(store, async (text) => {
    await change(() => store.setConnection("lost"));
    await advance(999);
    expect(text()).not.toContain("Reconnecting to desk…");
    await advance(1);
    expect(text()).toContain("Reconnecting to desk…");

    await change(() => store.setConnection("connecting"));
    await change(() => store.apply({ type: "synced", cursor: 0 }));
    expect(text()).not.toContain("Reconnecting to desk…");
  });
});

test("a dev restart shows only the restart banner", async () => {
  const store = createStore();
  store.apply({ type: "synced", cursor: 0 });
  await renderDesk(store, async (text) => {
    await change(() => store.apply({ type: "dev.restarting" }));
    await change(() => store.setConnection("lost"));
    await advance(5000);
    expect(text()).toContain("desk is restarting after a code change");
    expect(text()).not.toContain("Reconnecting to desk…");
  });
});

// Opening a page remounts the status slot, so the time lost is kept by the
// store and the banner comes back at once.
test("Reconnecting stays up while a page opens and closes", async () => {
  const store = createStore();
  store.apply({ type: "synced", cursor: 0 });
  await renderDesk(store, async (text) => {
    await change(() => store.setConnection("lost"));
    await advance(5000);
    const goTo = (hash: string) =>
      change(() => {
        location.hash = hash;
        window.dispatchEvent(new Event("hashchange"));
      });
    await goTo("#settings");
    expect(text()).toContain("Reconnecting to desk…");
    await goTo("");
    expect(text()).toContain("Reconnecting to desk…");
  });
});

// A desk that takes the socket and drops it before the replay syncs was
// never live again, so the banner stays and its count doesn't restart.
test("a socket that opens but drops before syncing keeps the count and the banner", async () => {
  const store = createStore();
  store.apply({ type: "synced", cursor: 0 });
  await renderDesk(store, async (text) => {
    await change(() => store.setConnection("lost"));
    await advance(600);
    await change(() => store.setConnection("connecting"));
    await change(() => store.setConnection("lost"));
    await advance(400);
    expect(text()).toContain("Reconnecting to desk…");
    await change(() => store.setConnection("connecting"));
    expect(text()).toContain("Reconnecting to desk…");
    await change(() => store.setConnection("lost"));
    expect(text()).toContain("Reconnecting to desk…");
  });
});
