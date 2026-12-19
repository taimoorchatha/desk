import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { connectLive } from "../../src/web/socket.ts";
import { createStore } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

// The localhost test below leaves its address behind, and a page opened at
// "localhost" shows only a link, so each test starts at 127.0.0.1.
beforeEach(() => {
  (globalThis as any).location = { hostname: "127.0.0.1", port: "4141", hash: "" };
});
afterEach(() => {
  for (const name of ["location", "history", "matchMedia"]) delete (globalThis as any)[name];
});

// Server rendering runs no effects, so this checks what a thread looks like
// from the store alone; the status banner and sockets are out of scope.
let cursor = 0;
function event(type: string, data: unknown, parent?: string): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", parent, type, v: 1, at, epoch: 0, data, cursor };
}

function render(events: StoredEvent[], live?: string): string {
  const store = createStore();
  for (const e of events) store.apply({ type: "event", event: e });
  if (live !== undefined) store.apply({ type: "live.text", thread: "t1", executionId: "x9", delta: live });
  (globalThis as any).location = { hash: "#t-t1" };
  return renderToStaticMarkup(<App store={store} />);
}

const created = event("thread.created", { title: "New thread", model: "m", effort: "medium", system: "s" });
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

test("shows user text and assistant text blocks, never thinking", () => {
  const html = render([
    created,
    event("msg.user", { text: "Hi <b>there</b>", clientId: "c1" }),
    event("msg.assistant", {
      executionId: "x1",
      model: "m",
      content: [
        { type: "thinking", thinking: "secret plan", signature: "sig" },
        { type: "text", text: "**Hello**", citations: null },
      ],
      stopReason: "end_turn",
      usage,
    }),
  ]);
  expect(html).toContain("Hi &lt;b&gt;there&lt;/b&gt;");
  expect(html).toContain("<strong>Hello</strong>");
  expect(html).not.toContain("secret plan");
});

test("labels an untitled thread with its first message", () => {
  const html = render([created, event("msg.user", { text: "Plan my week", clientId: "c1" })]);
  expect(html).toContain(">Plan my week</a>");
});

test("shows a refusal notice and a failed-reply notice", () => {
  const refusal = { executionId: "x1", model: "m", content: [], stopReason: "refusal", usage };
  const html = render([
    created,
    event("msg.assistant", refusal),
    event("execution.ended", { executionId: "x2", outcome: "failed", error: "overloaded" }),
  ]);
  expect(html).toContain("declined to answer");
  expect(html).toContain("The reply failed: overloaded");
});

test("shows streaming text while a reply runs", () => {
  const html = render([created, event("execution.started", { executionId: "x9" })], "Typing so");
  expect(html).toContain("Typing so");
  expect(html).toContain('class="caret"');
  expect(html).toContain('class="running"');
});

function reply(executionId: string, text: string, parent: string): StoredEvent {
  const content = [{ type: "text", text, citations: null }];
  return event("msg.assistant", { executionId, model: "m", content, stopReason: "end_turn", usage }, parent);
}

function expectInOrder(html: string, parts: string[]) {
  const positions = parts.map((part) => html.indexOf(part));
  expect(positions.every((position) => position >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
}

test("a message stored mid-reply renders after that reply", () => {
  const first = event("msg.user", { text: "First question", clientId: "c1" });
  const html = render([
    created,
    first,
    event("execution.started", { executionId: "x1" }),
    event("msg.user", { text: "Sent while replying", clientId: "c2" }),
    reply("x1", "The answer", first.id),
    event("execution.ended", { executionId: "x1", outcome: "done" }),
  ]);
  expectInOrder(html, ["First question", "The answer", "Sent while replying"]);
});

test("a failed reply's notice stays with its reply, after a message sent meanwhile is moved", () => {
  const first = event("msg.user", { text: "First question", clientId: "c1" });
  const html = render([
    created,
    first,
    event("execution.started", { executionId: "x1" }),
    event("msg.user", { text: "Sent while replying", clientId: "c2" }),
    reply("x1", "Half an answer", first.id),
    event("execution.ended", { executionId: "x1", outcome: "failed", error: "overloaded" }),
  ]);
  expectInOrder(html, ["First question", "Half an answer", "The reply failed: overloaded", "Sent while replying"]);
});

test("a failed reply with no message still shows its notice where it happened", () => {
  const html = render([
    created,
    event("msg.user", { text: "First question", clientId: "c1" }),
    event("execution.started", { executionId: "x1" }),
    event("execution.ended", { executionId: "x1", outcome: "failed", error: "overloaded" }),
    event("msg.user", { text: "Try again", clientId: "c2" }),
  ]);
  expectInOrder(html, ["First question", "The reply failed: overloaded", "Try again"]);
});

test("a failed follow-up with no reply shows its notice after the message it failed on", () => {
  const first = event("msg.user", { text: "First question", clientId: "c1" });
  const html = render([
    created,
    first,
    event("execution.started", { executionId: "x1" }),
    event("msg.user", { text: "Sent while replying", clientId: "c2" }),
    reply("x1", "The answer", first.id),
    event("execution.ended", { executionId: "x1", outcome: "done" }),
    event("execution.started", { executionId: "x2" }),
    event("execution.ended", { executionId: "x2", outcome: "failed", error: "overloaded" }),
  ]);
  expectInOrder(html, ["First question", "The answer", "Sent while replying", "The reply failed: overloaded"]);
});

test("says when desk is restarting after a code change, and when that failed", () => {
  const store = createStore();
  store.apply({ type: "dev.restarting" });
  expect(renderToStaticMarkup(<App store={store} />)).toContain("desk is restarting after a code change");
  store.apply({ type: "dev.failed" });
  expect(renderToStaticMarkup(<App store={store} />)).toContain("desk failed to start after a code change; fix it and save");
});

test("at localhost the page offers only the link to 127.0.0.1, and no sign-in", () => {
  (globalThis as any).location = { hostname: "localhost", port: "4141", hash: "" };
  const html = renderToStaticMarkup(<App store={createStore()} />);
  expect(html).toContain('<a href="http://127.0.0.1:4141">Open desk at http://127.0.0.1:4141</a>');
  expect(html).not.toContain("Sign in");
});

// The entry, not just App: it opens the live socket before App renders.
test("at localhost the page opens no socket and asks desk nothing", async () => {
  const realFetch = globalThis.fetch;
  const realWebSocket = globalThis.WebSocket;
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => asked.push(`fetch ${url}`)) as unknown as typeof fetch;
  globalThis.WebSocket = class {
    constructor(url: string) {
      asked.push(`socket ${url}`);
    }
  } as unknown as typeof WebSocket;
  (globalThis as any).location = { hostname: "localhost", host: "localhost:4330", port: "4330", hash: "" };
  const dom = installDom();
  Object.assign(globalThis, { top: globalThis, self: globalThis });
  (globalThis as any).document.getElementById = () => dom.container;
  // Its own copy of the module: headers.test.ts imports the entry too, and a
  // module runs once per process.
  const entry = "../../src/web/main.tsx?at-localhost";
  // The entry never unmounts its App, which stays subscribed to the package
  // registry: the next file to register a package re-rendered it with no
  // location left. So its root is caught here and unmounted, as in session.test.ts.
  const client = await import("react-dom/client");
  const createRoot = client.createRoot;
  const roots: ReturnType<typeof createRoot>[] = [];
  spyOn(client, "createRoot").mockImplementation(((container: any) => roots[roots.push(createRoot(container)) - 1]) as any);
  await act(async () => import(entry));
  expect(dom.container.textContent).toBe("deskOpen desk at http://127.0.0.1:4330");
  expect(asked).toEqual([]);
  await act(async () => roots[0]!.unmount());
  (client.createRoot as any).mockRestore();
  dom.uninstall();
  delete (globalThis as any).top;
  globalThis.fetch = realFetch;
  globalThis.WebSocket = realWebSocket;
});

// A client render whose every request gets `answer()`, with a live socket
// whose close the test fires.
let openPage: { done(): Promise<void> } | undefined;
afterEach(() => openPage?.done());

async function renderLive(answer: (url: string) => Response | Promise<Response>, close: { code: number }) {
  const realFetch = globalThis.fetch;
  const realWebSocket = globalThis.WebSocket;
  const sockets: any[] = [];
  globalThis.fetch = (async (url: string) => answer(url)) as unknown as typeof fetch;
  globalThis.WebSocket = class {
    constructor() {
      sockets.push(this);
    }
    close() {}
  } as unknown as typeof WebSocket;
  (globalThis as any).location = { hostname: "127.0.0.1", hash: "", pathname: "/", search: "" };
  (globalThis as any).history = { replaceState() {} };
  (globalThis as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const dom = installDom();
  const store = createStore();
  const live = connectLive("ws://x/api/live", store);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<App store={store} />));
  const page = {
    text: () => dom.container.textContent as string,
    close: () => act(async () => sockets[0].onclose(close)),
    // Safe to call twice: the test ends it, and afterEach ends it again when an
    // assertion failed first, so a failure can't leak the DOM into later files.
    async done() {
      if (openPage !== page) return;
      openPage = undefined;
      live.close();
      await act(async () => root.unmount());
      dom.uninstall();
      globalThis.fetch = realFetch;
      globalThis.WebSocket = realWebSocket;
    },
  };
  openPage = page;
  return page;
}

const signedIn = () => Response.json({ llm: "fake", version: "1", defaultWorkspace: "/w" });
const signedOut = (said = "Unauthorized") => new Response(said, { status: 401 });
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

test("a signed-in page whose socket is closed with 4401 shows screen 1 with the revoked line", async () => {
  let answer = signedIn;
  const page = await renderLive(() => answer(), { code: 4401 });
  expect(page.text()).not.toContain("Sign in to desk");
  answer = signedOut;
  await page.close();
  await settle();
  expect(page.text()).toContain("This browser isn't signed in to desk.This browser was signed out, from Settings or with desk link --revoke-all.");
  await page.done();
});

// Its socket is refused too, which the socket reads as revoked, and it may
// hear so before the page's own status check answers.
test("a browser that was never signed in shows no reason line, even when its socket hears first", async () => {
  let statusChecks = 0;
  let answerPage = (_: Response) => {};
  const page = await renderLive((url) => {
    const isPageCheck = url === "/api/status" && ++statusChecks === 1;
    if (isPageCheck) return new Promise((resolve) => (answerPage = resolve));
    return signedOut();
  }, { code: 1006 });
  await page.close();
  await settle();
  expect(page.text()).not.toContain("This browser was signed out");
  answerPage(signedOut());
  await settle();
  expect(page.text()).toStartWith("deskThis browser isn't signed in to desk.Sign in to desk");
  await page.done();
});

const goTo = (hash: string) =>
  act(async () => {
    (globalThis as any).location.hash = hash;
    window.dispatchEvent(new Event("hashchange"));
  });

// Leaving a page asks /api/status again, which now says 401 with no reason.
test("the socket's reason stays after a later status check hears 401", async () => {
  let answer = signedIn;
  const page = await renderLive(() => answer(), { code: 4401 });
  answer = signedOut;
  await page.close();
  await settle();
  await goTo("#elsewhere");
  await settle();
  expect(page.text()).toContain("This browser isn't signed in to desk.This browser was signed out, from Settings or with desk link --revoke-all.");
  await page.done();
});

// A fresh browser's refused socket stored "revoked"; then a link opened in
// another tab signed this browser in, and its next status check says 200.
test("a browser never signed in here isn't told it was signed out once it is signed in", async () => {
  let answer = () => signedOut();
  const page = await renderLive(() => answer(), { code: 1006 });
  await page.close();
  await settle();
  answer = signedIn;
  await goTo("#elsewhere");
  await settle();
  expect(page.text()).not.toContain("Sign in to desk");
  await page.done();
});

test("a page loaded after its session expired says the 30 days ended", async () => {
  const page = await renderLive(() => signedOut("Session expired"), { code: 1006 });
  await settle();
  expect(page.text()).toContain("Your sign-in lasted 30 days and has ended.");
  await page.done();
});
