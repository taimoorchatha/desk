import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StoredEvent } from "../../src/types.ts";
import { LoosenedBadge } from "../../src/web/packages/guard-rails/badge.tsx";
import { EnvFilesBanner, EnvFilesMark, EnvFilesSetting, reloadEnvSwitches } from "../../src/web/packages/env-files/index.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function created(thread: string, workspace: string): StoredEvent {
  cursor += 1;
  const data = { title: thread, model: "m", effort: "medium", system: "s", workspace };
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type: "thread.created", v: 1, at: `${cursor}`, epoch: 0, data, cursor };
}

// A fresh store and no switches before every test, so no test depends on what
// an earlier one switched on or moved, and the tests pass in any order.
let store = createStore();
function freshStore() {
  store = createStore();
  for (const each of [created("a", "/w1"), created("b", "/w2")]) store.apply({ type: "event", event: each });
}
const inStore = (node: React.ReactNode) => <StoreContext.Provider value={store}>{node}</StoreContext.Provider>;

// A fake server holding the switches, recording what the page asks of it.
const requests: { method: string; url: string; body?: unknown }[] = [];
let saved: Record<string, boolean> = {};
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  requests.push({ method: init?.method ?? "GET", url, body });
  if (body?.on !== undefined) saved = { ...saved, [body.workspace]: body.on };
  if (url === "/api/guard-rails") {
    const loosened = Object.values(saved).some(Boolean);
    return Response.json({ rails: loosened ? [{ state: "loosened", title: ".env files readable" }] : [], versions: [] });
  }
  return Response.json(body ? { ok: true } : saved);
}) as typeof fetch;
beforeEach(async () => {
  freshStore();
  saved = {};
  await reloadEnvSwitches();
  requests.length = 0;
});
afterEach(() => {
  requests.length = 0;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

test("with the switch off, no chat is marked", async () => {
  await reloadEnvSwitches();
  expect(renderToStaticMarkup(inStore(<EnvFilesMark thread="a" />))).toBe("");
  expect(renderToStaticMarkup(inStore(<EnvFilesBanner thread="a" />))).toBe("");
});

test("the owner's tick in Settings turns it on for one workspace, and that workspace's chats are marked", async () => {
  const dom = installDom();
  const boxes: any[] = [];
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  // Unmounted in finally, so a failed assertion can't leave a root subscribed
  // to the module's listeners after the DOM is gone.
  try {
    await act(async () => root.render(inStore(<EnvFilesSetting />)));
    const walk = (node: any) => {
      if (node.tagName === "input") boxes.push(node);
      node.childNodes?.forEach(walk);
    };
    walk(dom.container);
    expect(dom.container.textContent).toContain("Read .env files in /w1");
    expect(dom.container.textContent).toContain(".env.example, .env.sample and .env.template stay readable");
    const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
    expect(boxes.map((box) => props(box).checked)).toEqual([false, false]);
    await act(async () => props(boxes[0]).onChange({ target: { checked: true } }));
  } finally {
    await act(async () => root.unmount());
    dom.uninstall();
  }
  expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
    "PUT /api/settings/env-files",
    "GET /api/settings/env-files",
  ]);
  expect(renderToStaticMarkup(inStore(<EnvFilesMark thread="a" />))).toContain("reads .env");
  expect(renderToStaticMarkup(inStore(<EnvFilesBanner thread="a" />))).toContain("This chat can read its workspace");
  expect(renderToStaticMarkup(inStore(<EnvFilesMark thread="b" />))).toBe("");
});

test("a switch the owner set by hand in the file shows after a reload", async () => {
  saved = { "/w2": true };
  await reloadEnvSwitches();
  expect(renderToStaticMarkup(inStore(<EnvFilesMark thread="b" />))).toContain("reads .env");
});

test("the Settings notice says what the switch can't cover", () => {
  const text = renderToStaticMarkup(inStore(<EnvFilesSetting />));
  expect(text).toContain("through git history");
  expect(text).toContain("On Linux, commands are kept only from .env files at the top of the workspace");
  expect(text).toContain("desk runs Bun with BUN_OPTIONS=--no-env-file");
});

// Audit B-21: the mark follows the folder the chat works in now.
test("a chat moved into or out of a switched-on workspace gains or loses its mark", async () => {
  saved = { "/w2": true };
  await reloadEnvSwitches();
  const moved = (thread: string, workspace: string, previous: string): StoredEvent => {
    cursor += 1;
    const data = { workspace, previous, by: "owner" };
    return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type: "thread.workspace_changed", v: 1, at: `${cursor}`, epoch: 0, data, cursor };
  };
  store.apply({ type: "event", event: moved("a", "/w2", "/w1") });
  store.apply({ type: "event", event: moved("b", "/w3", "/w2") });
  expect(renderToStaticMarkup(inStore(<EnvFilesMark thread="a" />))).toContain("reads .env");
  expect(renderToStaticMarkup(inStore(<EnvFilesBanner thread="a" />))).toContain("This chat can read its workspace");
  expect(renderToStaticMarkup(inStore(<EnvFilesMark thread="b" />))).toBe("");
  expect(renderToStaticMarkup(inStore(<EnvFilesBanner thread="b" />))).toBe("");
});

// UAT1-1: the Guard rails badge on the Settings page itself follows the tick.
test("ticking and unticking a workspace updates the loosened badge at once", async () => {
  saved = {};
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  try {
    await act(async () =>
      root.render(
        inStore(
          <>
            <LoosenedBadge store={store} status={null} page="settings" />
            <EnvFilesSetting />
          </>,
        ),
      ),
    );
    expect(dom.container.textContent).not.toContain("Guard rails loosened");
    const box = (n: number): any => {
      const boxes: any[] = [];
      const walk = (node: any) => {
        if (node.tagName === "input") boxes.push(node);
        node.childNodes?.forEach(walk);
      };
      walk(dom.container);
      return boxes[n][Object.keys(boxes[n]).find((key) => key.startsWith("__reactProps"))!];
    };
    await act(async () => box(0).onChange({ target: { checked: true } }));
    expect(dom.container.textContent).toContain("Guard rails loosened: 1");
    await act(async () => box(0).onChange({ target: { checked: false } }));
    expect(dom.container.textContent).not.toContain("Guard rails loosened");
  } finally {
    await act(async () => root.unmount());
    dom.uninstall();
  }
});
