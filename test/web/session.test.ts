// The page's half of its session: kept from the sign-in link's fragment or
// the sign-in answer, and sent with every request to desk, as a header or in
// the live socket's URL.
import { afterEach, expect, spyOn, test } from "bun:test";
import { act, createElement } from "react";
import { deskFetch } from "../../src/web/api.ts";
import { takeSessionTokenFromUrl } from "../../src/web/session.ts";
import { SignedOut } from "../../src/web/signed-out.tsx";
import { connectLive, signedOutReason, signingOutHere } from "../../src/web/socket.ts";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const TOKEN = "ab".repeat(32);
const KEY = "desk.session";
const realFetch = globalThis.fetch;
const realWebSocket = globalThis.WebSocket;

afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.WebSocket = realWebSocket;
  for (const name of ["localStorage", "location", "history"]) delete (globalThis as any)[name];
});

// The browser's localStorage, holding these entries.
function storage(entries: Record<string, string> = {}): Map<string, string> {
  const saved = new Map(Object.entries(entries));
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  return saved;
}

// Each request's URL, with the token and content type it was sent with.
function recordFetches(answer: (url: string) => Response = () => new Response("ok")) {
  const sent: [string, string | null, string | null][] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sent.push([url, headers.get("x-desk-session"), headers.get("content-type")]);
    return answer(url);
  }) as typeof fetch;
  return sent;
}

test("a request to desk carries the page's token beside its own headers, and one to another host never does", async () => {
  storage({ [KEY]: TOKEN });
  const sent = recordFetches();
  await deskFetch("/api/threads", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  for (const elsewhere of ["https://example.com/x", "//example.com/x", "/\\example.com/x"]) await deskFetch(elsewhere);
  expect(sent).toEqual([
    ["/api/threads", TOKEN, "application/json"],
    ["https://example.com/x", null, null],
    ["//example.com/x", null, null],
    ["/\\example.com/x", null, null],
  ]);
});

test("a page with no token, or something else where it would be, sends none", async () => {
  const sent = recordFetches();
  await deskFetch("/api/status");
  storage({ [KEY]: "not-a-token" });
  await deskFetch("/api/status");
  expect(sent).toEqual([
    ["/api/status", null, null],
    ["/api/status", null, null],
  ]);
});

test("the live socket carries the token in its URL, where a browser can't add a header", () => {
  const urls: string[] = [];
  globalThis.WebSocket = class {
    constructor(url: string) {
      urls.push(url);
    }
    close() {}
  } as unknown as typeof WebSocket;
  connectLive("ws://x/api/live", createStore()).close();
  storage({ [KEY]: TOKEN });
  connectLive("ws://x/api/live", createStore()).close();
  expect(urls).toEqual(["ws://x/api/live", `ws://x/api/live?s=${TOKEN}`]);
});

// The address bar's replacements, as the page's history makes them.
function recordReplaces(): string[] {
  const replaced: string[] = [];
  (globalThis as any).history = { replaceState: (_state: unknown, _title: string, url: string) => replaced.push(url) };
  return replaced;
}

const KEPT = "cd".repeat(32);

test("the token a sign-in link put in the fragment is kept once desk accepts it, and leaves the address bar; any other hash stays", async () => {
  const saved = storage({ [KEY]: KEPT });
  const replaced = recordReplaces();
  const sent = recordFetches(() => Response.json({}));
  for (const hash of ["", "#t-t1", "#s=short", `#s=${TOKEN}x`]) {
    (globalThis as any).location = { hash, pathname: "/", search: "" };
    await takeSessionTokenFromUrl();
  }
  expect([saved.get(KEY), replaced, sent]).toEqual([KEPT, [], []]);
  (globalThis as any).location = { hash: `#s=${TOKEN}`, pathname: "/", search: "?x=1" };
  await takeSessionTokenFromUrl();
  // Asked with the link's token, not with the one the page already keeps.
  expect(sent).toEqual([["/api/status", TOKEN, null]]);
  expect(saved.get(KEY)).toBe(TOKEN);
  expect(replaced).toEqual(["/?x=1"]);
});

// Any page can send the browser to desk with a fragment of its own choosing.
test("a fragment's token that desk refuses, or can't be asked about, never replaces the one the page keeps", async () => {
  const saved = storage({ [KEY]: KEPT });
  const replaced = recordReplaces();
  const refused = () => new Response("Unauthorized", { status: 401 });
  const unreachable = () => {
    throw new TypeError("Failed to fetch");
  };
  for (const answer of [refused, unreachable]) {
    recordFetches(answer);
    (globalThis as any).location = { hash: `#s=${"0".repeat(64)}`, pathname: "/", search: "" };
    await takeSessionTokenFromUrl();
  }
  expect(saved.get(KEY)).toBe(KEPT);
  expect(replaced).toEqual(["/", "/"]);
});

// The entry, not just the function: it must ask desk before the socket opens.
test("a tab sent to desk with a stranger's fragment opens its socket with the token the page keeps", async () => {
  storage({ [KEY]: KEPT });
  recordReplaces();
  recordFetches(() => new Response("Unauthorized", { status: 401 }));
  const sockets: string[] = [];
  globalThis.WebSocket = class {
    constructor(url: string) {
      sockets.push(url);
    }
    close() {}
  } as unknown as typeof WebSocket;
  (globalThis as any).location = { hostname: "127.0.0.1", host: "127.0.0.1:4330", hash: `#s=${"0".repeat(64)}`, pathname: "/", search: "" };
  const dom = installDom();
  Object.assign(globalThis, { top: globalThis, self: globalThis, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  (globalThis as any).document.getElementById = () => dom.container;
  // Its own copy of the module: other test files import the entry too, and a
  // module runs once per process.
  const entry = "../../src/web/main.tsx?fragment";
  // The entry never unmounts its App. Left mounted, it stays subscribed to the
  // models store, and the next file to refresh models updates it with no DOM
  // left, which fails that file and every one after it (Linux ran them in an
  // order that showed it).
  const client = await import("react-dom/client");
  const createRoot = client.createRoot;
  const roots: ReturnType<typeof createRoot>[] = [];
  spyOn(client, "createRoot").mockImplementation(((container: any) => roots[roots.push(createRoot(container)) - 1]) as any);
  await act(async () => {
    await import(entry);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(sockets).toEqual([`ws://127.0.0.1:4330/api/live?s=${KEPT}`]);
  expect(roots.length).toBe(1);
  await act(async () => roots[0]!.unmount());
  expect(dom.container.childNodes).toEqual([]);
  (client.createRoot as any).mockRestore();
  dom.uninstall();
  delete (globalThis as any).top;
  delete (globalThis as any).matchMedia;
});

// The state route's signed-in answer is the one time desk sends the token.
test("the signed-out page keeps the token that comes with the session, before it reloads into desk", async () => {
  const saved = storage();
  const reloads: (string | undefined)[] = [];
  (globalThis as any).location = { reload: () => reloads.push(saved.get(KEY)) };
  const started = { id: "cd".repeat(32), code: "BKTW", expiresInSec: 120, machine: "m", asker: "a" };
  recordFetches((url) => (url === "/api/signin" ? Response.json(started, { status: 202 }) : Response.json({ state: "signed-in", session: TOKEN })));
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(createElement(SignedOut, { reason: null, pollMs: 1 })));
  const findButton = (node: any): any => (node.tagName === "button" ? node : node.childNodes?.map(findButton).find(Boolean));
  const button = findButton(dom.container);
  await act(async () => button[Object.keys(button).find((key) => key.startsWith("__reactProps"))!].onClick());
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(reloads).toEqual([TOKEN]);
  await act(async () => root.unmount());
  dom.uninstall();
});

// Live sockets the test drives by hand, each with the URL it was opened at.
function recordSockets(): any[] {
  const sockets: any[] = [];
  globalThis.WebSocket = class {
    constructor(public url: string) {
      sockets.push(this);
    }
    send() {}
    close() {}
  } as unknown as typeof WebSocket;
  return sockets;
}

// What another tab's localStorage.setItem fires in this one.
function storedInAnotherTab(key: string) {
  globalThis.dispatchEvent(Object.assign(new Event("storage"), { key }));
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

// A link opened in a second tab ends this tab's session, but that tab stores
// the new token only once its page has loaded: after this one heard a 401.
test("a page signed out by a link opened in another tab carries on once that tab stores its token", async () => {
  const saved = storage({ [KEY]: KEPT });
  // desk accepts only the token the other tab's link brought.
  let accepted = TOKEN;
  const sent = recordFetches(() => (saved.get(KEY) === accepted ? Response.json({}) : new Response("Unauthorized", { status: 401 })));
  const sockets = recordSockets();
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1] });
  sockets[0].onopen();
  signingOutHere(store, true);
  sockets[0].onclose({ code: 4401, reason: "Signed out" });
  await settle();
  expect(signedOutReason(store)).toBe("you-signed-out");
  storedInAnotherTab("desk.panes");
  await settle();
  expect(sent.length).toBe(1);
  saved.set(KEY, TOKEN);
  // Two tabs may store theirs at once; one check is enough, and two would reconnect twice.
  storedInAnotherTab(KEY);
  storedInAnotherTab(KEY);
  await settle();
  expect(signedOutReason(store)).toBe(null);
  expect(sockets.map((socket) => socket.url)).toEqual([`ws://x/api/live?s=${KEPT}`, `ws://x/api/live?s=${TOKEN}`]);
  // Signed in again, so the next end, a revoke, is no longer this page's own sign-out.
  accepted = "";
  sockets[1].onopen();
  sockets[1].onclose({ code: 4401, reason: "Signed out" });
  await settle();
  expect(signedOutReason(store)).toBe("revoked");
  live.close();
});

test("a check that went out with the old token asks again when another tab stored a new one meanwhile", async () => {
  const saved = storage({ [KEY]: KEPT });
  const sent = recordFetches(() => {
    const answer = saved.get(KEY) === TOKEN ? Response.json({}) : new Response("Unauthorized", { status: 401 });
    // The other tab stores its token while this check is out.
    saved.set(KEY, TOKEN);
    return answer;
  });
  const sockets = recordSockets();
  const store = createStore();
  const live = connectLive("ws://x/api/live", store, { backoffMs: [1] });
  sockets[0].onopen();
  sockets[0].onclose({ code: 4401, reason: "Signed out" });
  await settle();
  expect(sent.map(([url, token]) => [url, token])).toEqual([
    ["/api/status", KEPT],
    ["/api/status", TOKEN],
  ]);
  expect(signedOutReason(store)).toBe(null);
  expect(sockets.map((socket) => socket.url)).toEqual([`ws://x/api/live?s=${KEPT}`, `ws://x/api/live?s=${TOKEN}`]);
  live.close();
});
