// The chat's connectors menu: a switch per connector the chat started with, a
// line for one connected since, nothing when there is none, and the owner's
// switch posted to the chat's own route.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { ConnectorsMenu } from "../../src/web/packages/chat-view/connectors.tsx";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(type: string, data: unknown): StoredEvent {
  cursor += 1;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at: `${String(cursor).padStart(13, "0")}-000000`, epoch: 0, data, cursor };
}
const pinned = [{ id: "notion", name: "Notion", tools: [{ name: "notion__notion-search", mcpName: "notion-search", readOnly: true }] }];
const created = (connectors?: unknown) => event("thread.created", { title: "T", model: "m", effort: "medium", system: "s", connectors });
const toggled = (id: string, on: boolean) => event("connector.toggled", { id, on });
const server = (id: string, name: string, extra: object = {}) => ({ id, name, kind: "remote", on: true, connected: true, workspace: null, tools: { on: 1, total: 1, changed: 0 }, error: null, ...extra });

const realFetch = globalThis.fetch;
let posted: { url: string; body: any }[];
let listed: object[];
let refuse: string | null;
beforeEach(() => {
  posted = [];
  listed = [];
  refuse = null;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.body) {
      posted.push({ url, body: JSON.parse(String(init.body)) });
      if (refuse) return new Response(refuse, { status: 409 });
    }
    return Response.json(url === "/api/connectors" ? { servers: listed } : { ok: true });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function mount(events: StoredEvent[], running = false) {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<ConnectorsMenu thread="t1" events={events} running={running} />));
  const find = (match: (node: any) => boolean) => {
    const found: any[] = [];
    const visit = (node: any) => {
      if (node.nodeType === 1 && match(node)) found.push(node);
      node.childNodes?.forEach(visit);
    };
    visit(dom.container);
    return found;
  };
  const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
  const openMenu = () => act(async () => props(find((node) => node.tagName === "button")[0]).onClick({}));
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { text: () => dom.container.textContent as string, find, props, openMenu, done };
}

test("a chat with no connector, and none connected, shows no menu", async () => {
  const ui = await mount([created()]);
  expect(ui.text()).toBe("");
  expect(ui.find((node) => node.tagName === "button").length).toBe(0);
  await ui.done();
});

test("each connector the chat started with is a switch, on until the owner's last switch says off", async () => {
  const ui = await mount([created(pinned)]);
  await ui.openMenu();
  expect(ui.text()).toContain("Notion");
  expect(ui.props(ui.find((node) => node.tagName === "input")[0]).checked).toBe(true);
  await ui.done();

  const off = await mount([created(pinned), toggled("notion", false)]);
  await off.openMenu();
  expect(off.props(off.find((node) => node.tagName === "input")[0]).checked).toBe(false);
  await off.done();

  const back = await mount([created(pinned), toggled("notion", false), toggled("notion", true)]);
  await back.openMenu();
  expect(back.props(back.find((node) => node.tagName === "input")[0]).checked).toBe(true);
  await back.done();
});

test("a switch posts the chat's own connector route", async () => {
  const ui = await mount([created(pinned)]);
  await ui.openMenu();
  await act(async () => ui.props(ui.find((node) => node.tagName === "input")[0]).onChange({ target: { checked: false } }));
  expect(posted).toEqual([{ url: "/api/threads/t1/connectors", body: { id: "notion", on: false } }]);
  await ui.done();
});

test("a refused switch shows the server's words", async () => {
  refuse = "Wait for the reply to end before turning a connector off or on.";
  const ui = await mount([created(pinned)]);
  await ui.openMenu();
  await act(async () => ui.props(ui.find((node) => node.tagName === "input")[0]).onChange({ target: { checked: false } }));
  expect(ui.text()).toContain("Wait for the reply to end before turning a connector off or on.");
  await ui.done();
});

test("switches are disabled while a reply runs", async () => {
  const ui = await mount([created(pinned)], true);
  await ui.openMenu();
  expect(ui.props(ui.find((node) => node.tagName === "input")[0]).disabled).toBe(true);
  await ui.done();
});

test("a chat made before a connector was connected says to start a new chat", async () => {
  listed = [server("notion", "Notion"), server("wiki", "Wiki", { on: false }), server("gone", "Gone", { connected: false })];
  const ui = await mount([created()]);
  await ui.openMenu();
  expect(ui.text()).toContain("Notion wasn't part of this chat when it started. Start a new chat to use it.");
  expect(ui.text()).not.toContain("Wiki");
  expect(ui.text()).not.toContain("Gone");
  await ui.done();
});

test("a connector the chat has is never listed as missing", async () => {
  listed = [server("notion", "Notion")];
  const ui = await mount([created(pinned)]);
  await ui.openMenu();
  expect(ui.text()).not.toContain("Start a new chat");
  await ui.done();
});
