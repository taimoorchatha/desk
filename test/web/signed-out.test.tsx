// The signed-out page against a fake desk: what each screen says, and which
// sign-in routes it calls, when.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { SignedOut } from "../../src/web/signed-out.tsx";
import type { SignedOutReason } from "../../src/web/socket.ts";
import { installDom } from "./dom.ts";

const STARTED = { id: "ab".repeat(32), code: "BKTW", expiresInSec: 120, machine: "taimoors-mac", asker: "Google Chrome" };

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as any).location;
});

// `answers` maps a route to what it says, in turn; the last answer repeats.
function fakeDesk(answers: Record<string, Response[]>) {
  const posts: { url: string; body: unknown; keepalive?: boolean }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    posts.push({ url, body: JSON.parse(String(init?.body)), keepalive: init?.keepalive });
    const queue = answers[url]!;
    return (queue.length > 1 ? queue.shift()! : queue[0]!).clone();
  }) as typeof fetch;
  return posts;
}

const started = () => Response.json(STARTED, { status: 202 });
const state = (name: string) => Response.json({ state: name });
const wait = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

async function renderPage(reason: SignedOutReason | null = null) {
  const reloads: string[] = [];
  (globalThis as any).location = { reload: () => reloads.push("reload") };
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<SignedOut reason={reason} pollMs={5} />));
  const find = (match: (node: any) => boolean) => {
    const found: any[] = [];
    const walk = (node: any) => {
      if (match(node)) found.push(node);
      node.childNodes?.forEach(walk);
    };
    walk(dom.container);
    return found;
  };
  const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
  const button = (label: string) => find((node) => node.tagName === "button" && node.textContent === label)[0];
  const click = async (label: string) => act(async () => props(button(label)).onClick());
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { text: () => dom.container.textContent as string, find, props, button, click, reloads, done };
}

test("screen 1 offers the button and the other ways, and asks desk nothing by itself", async () => {
  const posts = fakeDesk({});
  const page = await renderPage();
  expect(page.text()).toContain("This browser isn't signed in to desk.");
  expect(page.button("Sign in to desk")).toBeDefined();
  expect(page.text()).toContain("Other ways to sign in");
  expect(page.text()).toContain("Run desk link in a terminal on the computer desk runs on, and open the link it prints.");
  expect(page.text()).toContain("From a desk checkout, run bun run dev link instead.");
  await wait(20);
  expect(posts).toEqual([]);
  await page.done();
});

test("the button shows the code to type, the machine and the asker", async () => {
  fakeDesk({ "/api/signin": [started()], "/api/signin/state": [state("waiting")] });
  const page = await renderPage();
  await page.click("Sign in to desk");
  expect(page.text()).toContain("Check the desk window");
  expect(page.text()).toContain("A desk window has opened on taimoors-mac. It should say it was asked by Google Chrome. Type this code there:");
  expect(page.text()).toContain("The window closes in 2 minutes.");
  expect(page.text()).toContain("Don't see it? It may be behind another window or on another desktop.");
  const code = page.find((node) => node.textContent === "BKTW" && node.tagName === "p")[0];
  expect(code.attributes["aria-label"]).toBe("B K T W");
  await page.done();
});

test("a double click starts one request", async () => {
  const posts = fakeDesk({ "/api/signin": [started()], "/api/signin/state": [state("waiting")] });
  const page = await renderPage();
  const onClick = page.props(page.button("Sign in to desk")).onClick;
  await act(async () => {
    void onClick();
    void onClick();
  });
  expect(posts.filter((post) => post.url === "/api/signin")).toHaveLength(1);
  await page.done();
});

test("the page polls the request's state with its id, and reloads into desk once signed in", async () => {
  const posts = fakeDesk({ "/api/signin": [started()], "/api/signin/state": [state("waiting"), state("signed-in")] });
  const page = await renderPage();
  await page.click("Sign in to desk");
  await wait(40);
  const polls = posts.filter((post) => post.url === "/api/signin/state");
  expect(polls).toHaveLength(2);
  expect(polls[0]!.body).toEqual({ id: STARTED.id });
  expect(page.reloads).toEqual(["reload"]);
  await page.done();
});

test("Cancel posts the id to /cancel, stops polling and goes back to screen 1", async () => {
  const posts = fakeDesk({ "/api/signin": [started()], "/api/signin/state": [state("waiting")], "/api/signin/cancel": [Response.json({ ok: true })] });
  const page = await renderPage();
  await page.click("Sign in to desk");
  await page.click("Cancel");
  expect(posts).toContainEqual({ url: "/api/signin/cancel", body: { id: STARTED.id }, keepalive: false });
  expect(page.text()).toContain("This browser isn't signed in to desk.");
  const pollsSoFar = posts.length;
  await wait(30);
  expect(posts).toHaveLength(pollsSoFar);
  await page.done();
});

// desk made the session at that poll and set the cookie, so the Cancel after
// it finds nothing to cancel: only desk itself is the honest screen.
test("a poll already in flight when Cancel is clicked still reloads if it answers signed in", async () => {
  let answerPoll = (_: Response) => {};
  globalThis.fetch = (async (url: string) => {
    if (url === "/api/signin") return started();
    if (url === "/api/signin/state") return new Promise((resolve) => (answerPoll = resolve));
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;
  const page = await renderPage();
  await page.click("Sign in to desk");
  await wait(20);
  await page.click("Cancel");
  answerPoll(state("signed-in"));
  await wait(20);
  expect(page.reloads).toEqual(["reload"]);
  await page.done();
});

for (const name of ["cancelled", "gone"]) {
  test(`a poll that hears ${name} goes back to screen 1 with no message`, async () => {
    fakeDesk({ "/api/signin": [started()], "/api/signin/state": [state(name)] });
    const page = await renderPage();
    await page.click("Sign in to desk");
    await wait(30);
    expect(page.text()).toStartWith("deskThis browser isn't signed in to desk.Sign in to desk");
    await page.done();
  });
}

const FAILURES: [string, string][] = [
  ["declined", `Not signed inSomeone pressed "Don't sign in" in the desk window.`],
  ["wrong-code", "That code didn't matchThe code typed in the desk window wasn't BKTW. Each window takes one try."],
  ["timed-out", "The window closedNobody answered the desk window within 2 minutes."],
  ["two-requests", "Two browsers asked at oncedesk cancelled both to be safe. If only you clicked Sign in, try again."],
  ["no-window", "desk couldn't open its windowSomething stopped the window from appearing on this computer."],
];

for (const [name, copy] of FAILURES) {
  test(`a request that ended ${name} says so, and Try again goes back to screen 1 without asking desk`, async () => {
    const posts = fakeDesk({ "/api/signin": [started()], "/api/signin/state": [state(name)] });
    const page = await renderPage();
    await page.click("Sign in to desk");
    await wait(30);
    expect(page.text()).toContain(copy);
    expect(page.text()).toContain("Other ways to sign in");
    const asked = posts.length;
    await page.click("Try again");
    expect(page.text()).toContain("This browser isn't signed in to desk.");
    expect(posts).toHaveLength(asked);
    await page.done();
  });
}

const REFUSED_STARTS: [Response, string][] = [
  [Response.json({ error: "two-requests" }, { status: 409 }), "Two browsers asked at once"],
  [Response.json({ error: "too-many", retryInSec: 290 }, { status: 429 }), "Too many triesTry again in 5 minutes, or sign in with a link."],
  [Response.json({ error: "busy", retryInSec: 3 }, { status: 429 }), "One momentdesk is checking another sign-in. Try again in a few seconds."],
  [Response.json({ error: "not-owner", reason: "other-user", user: "taimoor" }, { status: 403 }), "This browser can't sign in.desk signs in only browsers run by the account it runs as (taimoor). Use that account, or run desk under this one."],
  [Response.json({ error: "not-owner", reason: "desk-child", user: "taimoor" }, { status: 403 }), "This program can't sign in.It was started by desk itself. Open desk in your own browser."],
  [Response.json({ error: "not-owner", reason: "not-found", user: "taimoor" }, { status: 403 }), "desk couldn't tell who is asking.It refuses when it can't see the program at the other end. Sign in with a link."],
];

for (const [answer, copy] of REFUSED_STARTS) {
  test(`a start answered ${answer.status} shows "${copy.slice(0, 30)}"`, async () => {
    fakeDesk({ "/api/signin": [answer] });
    const page = await renderPage();
    await page.click("Sign in to desk");
    expect(page.text()).toContain(copy);
    await page.done();
  });
}

const isDetails = (node: any) => node.tagName === "details";

test("refused as not-found, the other ways are open", async () => {
  fakeDesk({ "/api/signin": [Response.json({ error: "not-owner", reason: "not-found", user: "taimoor" }, { status: 403 })] });
  const page = await renderPage();
  await page.click("Sign in to desk");
  expect(page.find(isDetails)[0].attributes.open).toBeDefined();
  await page.done();
});

const NO_WINDOW: [string, string][] = [
  ["no-screen", "desk runs on cloud-1, where it can't open a window. On that computer, run:desk linkand open the link it prints here. Each link works once, within 10 minutes."],
  ["no-peer-check", "desk can't check which program is asking, so it won't open a window. On cloud-1, run:desk link"],
];

for (const [reason, copy] of NO_WINDOW) {
  test(`with no window (${reason}) the page says to sign in with a link, open, with no Try again`, async () => {
    fakeDesk({ "/api/signin": [Response.json({ window: false, machine: "cloud-1", reason })] });
    const page = await renderPage();
    await page.click("Sign in to desk");
    expect(page.text()).toContain(`Sign in with a link${copy}`);
    expect(page.button("Try again")).toBeUndefined();
    expect(page.find(isDetails)[0].attributes.open).toBeDefined();
    await page.done();
  });
}

const REASONS: [SignedOutReason, string][] = [
  ["you-signed-out", "You signed out."],
  ["expired", "Your sign-in lasted 30 days and has ended. Sign in again to carry on."],
  ["revoked", "This browser was signed out, from Settings or with desk link --revoke-all."],
];

for (const [reason, line] of REASONS) {
  test(`screen 1 says why the session ended: ${reason}`, async () => {
    fakeDesk({});
    const page = await renderPage(reason);
    expect(page.text()).toContain(`This browser isn't signed in to desk.${line}Sign in to desk`);
    await page.done();
  });
}

test("leaving the page while waiting cancels the request with a keepalive post", async () => {
  const posts = fakeDesk({ "/api/signin": [started()], "/api/signin/state": [state("waiting")], "/api/signin/cancel": [Response.json({ ok: true })] });
  const page = await renderPage();
  await page.click("Sign in to desk");
  await act(async () => window.dispatchEvent(new Event("pagehide")));
  expect(posts).toContainEqual({ url: "/api/signin/cancel", body: { id: STARTED.id }, keepalive: true });
  await page.done();
});
