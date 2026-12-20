import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { BrowsersSection } from "../../src/web/packages/settings/browsers.tsx";
import { settings } from "../../src/web/packages/settings/index.tsx";
import { connectLive, signedOutReason } from "../../src/web/socket.ts";
import { createStore, StoreContext } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const THIS = { id: "aaaaaaaaaaaaaaaa", browser: "Chrome", method: "window", createdAt: "2026-12-03T12:00:00Z", expiresAt: "2027-01-02T12:00:00Z", current: true };
const OTHER = { id: "bbbbbbbbbbbbbbbb", browser: "Safari", method: "link", createdAt: "2026-12-14T12:00:00Z", expiresAt: "2027-01-13T12:00:00Z", current: false };

const realFetch = globalThis.fetch;
const realWebSocket = globalThis.WebSocket;
afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.WebSocket = realWebSocket;
});

// A fake desk: /api/sessions lists `sessions`, every POST is recorded, and
// /api/status says signed out.
function fakeDesk(sessions: object[]) {
  const posts: { url: string; body: unknown }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url === "/api/sessions") return Response.json(sessions);
    if (url === "/api/status") return new Response("Unauthorized", { status: 401 });
    posts.push({ url, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true });
  }) as typeof fetch;
  return posts;
}

async function renderSection() {
  const store = createStore();
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  const section = (
    <StoreContext.Provider value={store}>
      <BrowsersSection />
    </StoreContext.Provider>
  );
  await act(async () => root.render(section));
  const buttons = () => {
    const found: any[] = [];
    const walk = (node: any) => {
      if (node.tagName === "button") found.push(node);
      node.childNodes?.forEach(walk);
    };
    walk(dom.container);
    return found;
  };
  const click = async (button: any) => {
    const props = button[Object.keys(button).find((key) => key.startsWith("__reactProps"))!];
    await act(async () => props.onClick());
  };
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { store, text: () => dom.container.textContent as string, buttons, click, done };
}

test("Settings lists Browsers signed in", () => {
  expect(settings.slots?.["settings.section"]).toContainEqual({ id: "browsers", title: "Browsers signed in", group: "General", render: BrowsersSection });
});

test("each browser shows its name, how it signed in, and when it ends", async () => {
  fakeDesk([THIS, OTHER]);
  const ui = await renderSection();
  expect(ui.text()).toContain("Chrome · this browser · signed in with the desk window, 3 Dec · ends 2 Jan");
  expect(ui.text()).toContain("Safari · signed in with a link, 14 Dec · ends 13 Jan");
  expect(ui.text()).toContain("desk link --revoke-all does the same as Sign out everywhere");
  await ui.done();
});

test("Sign out on another browser revokes it by id and lists again", async () => {
  const posts = fakeDesk([THIS, OTHER]);
  const ui = await renderSection();
  await ui.click(ui.buttons()[1]);
  expect(posts).toEqual([{ url: "/api/sessions/revoke", body: { id: OTHER.id } }]);
  expect(signedOutReason(ui.store)).toBe(null);
  await ui.done();
});

// The server answers a sign-out by closing this page's socket with 4401.
test("Sign out on this browser signs out, and the closed socket says you signed out", async () => {
  const posts = fakeDesk([THIS, OTHER]);
  const sockets: any[] = [];
  globalThis.WebSocket = class {
    constructor() {
      sockets.push(this);
    }
    close() {}
  } as unknown as typeof WebSocket;
  const ui = await renderSection();
  const live = connectLive("ws://x/api/live", ui.store);
  await ui.click(ui.buttons()[0]);
  expect(posts).toEqual([{ url: "/api/sign-out", body: {} }]);
  await act(async () => sockets[0].onclose({ code: 4401 }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(signedOutReason(ui.store)).toBe("you-signed-out");
  live.close();
  await ui.done();
});

test("Sign out everywhere asks once, and Cancel posts nothing", async () => {
  const posts = fakeDesk([THIS]);
  const ui = await renderSection();
  const everywhere = () => ui.buttons().find((button) => button.textContent === "Sign out everywhere");
  await ui.click(everywhere());
  expect(ui.text()).toContain("Sign out every browser signed in to this desk, this one included?");
  await ui.click(ui.buttons().find((button) => button.textContent === "Cancel"));
  expect(posts).toEqual([]);
  await ui.click(everywhere());
  await ui.click(everywhere());
  expect(posts).toEqual([{ url: "/api/sessions/revoke", body: { all: true } }]);
  await ui.done();
});

test("a refused sign-out shows desk's words", async () => {
  globalThis.fetch = (async (url: string) => {
    if (url === "/api/sessions") return Response.json([THIS]);
    return Response.json({ error: "Not now" }, { status: 400 });
  }) as typeof fetch;
  const ui = await renderSection();
  await ui.click(ui.buttons()[0]);
  expect(ui.text()).toContain("Not now");
  await ui.done();
});
