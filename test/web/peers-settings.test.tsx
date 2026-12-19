import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { LoosenedBadge } from "../../src/web/packages/guard-rails/badge.tsx";
import { PeerSetting } from "../../src/web/packages/peers/settings.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function created(thread: string, workspace: string): StoredEvent {
  cursor += 1;
  const data = { title: thread, model: "m", effort: "medium", system: "s", workspace };
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type: "thread.created", v: 1, at: `${cursor}`, epoch: 0, data, cursor };
}

function storeWith(events: StoredEvent[]) {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  return store;
}

test("the sidebar links to Settings, where the peers package adds its section", () => {
  (globalThis as any).location = { hash: "#settings" };
  const html = renderToStaticMarkup(<App store={storeWith([])} />);
  expect(html).toContain('<a class="settings-link" href="#settings">Settings</a>');
  expect(html).toContain("<h1>Settings</h1>");
  expect(html).toContain("<h2>Work requested by another chat</h2>");
});

const realFetch = globalThis.fetch;
afterEach(() => {
  delete (globalThis as any).location;
  globalThis.fetch = realFetch;
});

test("the section shows the setting for every workspace and each one in use, and saves the owner's choice", async () => {
  const requests: { method: string; body?: unknown }[] = [];
  let saved = { mode: "ask", workspaces: { "/w1": "own_rules" } as Record<string, string> };
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method: init?.method ?? "GET", body });
    if (body) saved = { ...saved, workspaces: { ...saved.workspaces, [body.workspace]: body.mode } };
    return Response.json(body ? { ok: true } : saved);
  }) as typeof fetch;
  const store = storeWith([created("a", "/w1"), created("b", "/w2")]);
  const dom = installDom();
  const selects: any[] = [];
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<StoreContext.Provider value={store}><PeerSetting /></StoreContext.Provider>));
    const walk = (node: any) => {
      if (node.tagName === "select") selects.push(node);
      node.childNodes?.forEach(walk);
    };
    walk(dom.container);
    expect(dom.container.textContent).toContain("/w1");
    expect(dom.container.textContent).toContain("/w2");
    const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
    expect(selects.map((select) => props(select).value)).toEqual(["ask", "own_rules", "default"]);
    await act(async () => props(selects[2]).onChange({ target: { value: "own_rules" } }));
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
  expect(requests).toEqual([{ method: "GET" }, { method: "PUT", body: { mode: "own_rules", workspace: "/w2" } }, { method: "GET" }]);
});

test("a chat that moved lists the folder it works in now", async () => {
  globalThis.fetch = (async () => Response.json({ mode: "ask", workspaces: {} })) as unknown as typeof fetch;
  const first = created("a", "/w1");
  cursor += 1;
  const data = { workspace: "/w3", previous: "/w1", by: "owner" };
  const moved: StoredEvent = { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "a", type: "thread.workspace_changed", v: 1, at: `${cursor}`, epoch: 0, data, cursor };
  const store = storeWith([first, moved]);
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<StoreContext.Provider value={store}><PeerSetting /></StoreContext.Provider>));
    expect(dom.container.textContent).toContain("/w3");
    expect(dom.container.textContent).not.toContain("/w1");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});

// The same as the .env switch: this one marks no chat, so the badge is the only sign.
test("choosing the chat's own rules shows the loosened badge at once, and asking again clears it", async () => {
  let mode = "ask";
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (body) mode = body.mode;
    if (url === "/api/guard-rails") {
      const rails = mode === "own_rules" ? [{ state: "loosened", title: "Work requested by another chat" }] : [];
      return Response.json({ rails, versions: [] });
    }
    return Response.json(body ? { ok: true } : { mode, workspaces: {} });
  }) as typeof fetch;
  const store = storeWith([created("a", "/w1")]);
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    const page = (
      <StoreContext.Provider value={store}>
        <LoosenedBadge store={store} status={null} page="settings" />
        <PeerSetting />
      </StoreContext.Provider>
    );
    await act(async () => root.render(page));
    expect(dom.container.textContent).not.toContain("Guard rails loosened");
    const select = (): any => {
      const found: any[] = [];
      const walk = (node: any) => {
        if (node.tagName === "select") found.push(node);
        node.childNodes?.forEach(walk);
      };
      walk(dom.container);
      return found[0][Object.keys(found[0]).find((key) => key.startsWith("__reactProps"))!];
    };
    await act(async () => select().onChange({ target: { value: "own_rules" } }));
    expect(dom.container.textContent).toContain("Guard rails loosened: 1");
    await act(async () => select().onChange({ target: { value: "ask" } }));
    expect(dom.container.textContent).not.toContain("Guard rails loosened");
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
});
