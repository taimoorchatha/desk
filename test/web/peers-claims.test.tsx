import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ClaimMarks } from "../../src/web/packages/peers/claims.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(thread: string, type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at, epoch: 0, data, cursor };
}

const created = (thread: string, title: string, workspace = "/w") =>
  event(thread, "thread.created", { title, model: "m", effort: "medium", system: "s", workspace });
const claim = (path: string, thread: string, workspace = "/w") => event(thread, "file.claimed", { path, thread, workspace });
const chats = [created("A", "Writer"), created("B", "Reader"), created("C", "Elsewhere", "/other")];

function header(events: StoredEvent[], thread: string) {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  return (
    <StoreContext.Provider value={store}>
      <ClaimMarks thread={thread} />
    </StoreContext.Provider>
  );
}

test("a chat's header shows its own claims, and another chat's in its workspace with the override", () => {
  const events = [...chats, event("A", "execution.started", { executionId: "x1" }), claim("src/a.ts", "A")];
  expect(renderToStaticMarkup(header(events, "A"))).toContain("Working on src/a.ts");
  const other = renderToStaticMarkup(header(events, "B"));
  expect(other).toContain("src/a.ts: chat Writer is working on it");
  expect(other).toContain("Let this chat write it anyway");
  expect(renderToStaticMarkup(header(events, "C"))).toBe("");
});

test("a claim stops showing once released, or 10 minutes after its execution ended", () => {
  const running = [...chats, event("A", "execution.started", { executionId: "x1" }), claim("src/a.ts", "A")];
  const released = [...running, event("A", "file.released", { path: "src/a.ts", thread: "A", workspace: "/w" })];
  expect(renderToStaticMarkup(header(released, "B"))).toBe("");
  // The test clock's times are near 1970, so an ended execution lapsed long ago.
  const ended = [...running, event("A", "execution.ended", { executionId: "x1", outcome: "done" })];
  expect(renderToStaticMarkup(header(ended, "B"))).toBe("");
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("the override releases the holder's claim through the peers route", async () => {
  const posted: { url: string; body: unknown }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    posted.push({ url, body: JSON.parse(String(init.body)) });
    return Response.json({ ok: true });
  }) as typeof fetch;
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(header([...chats, claim("src/a.ts", "A")], "B")));
    const button = dom.container.childNodes[0].childNodes.find((node: any) => node.tagName === "span").childNodes.at(-1);
    const props = button[Object.keys(button).find((key) => key.startsWith("__reactProps"))!];
    await act(async () => props.onClick());
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
  expect(posted).toEqual([{ url: "/api/threads/A/peers", body: { release: "src/a.ts" } }]);
});

test("a chat that moved sees the claims of the folder it works in now", () => {
  const events = [...chats, event("A", "execution.started", { executionId: "x1" }), claim("src/a.ts", "A")];
  events.push(event("C", "thread.workspace_changed", { workspace: "/w", previous: "/other", by: "owner" }));
  expect(renderToStaticMarkup(header(events, "C"))).toContain("src/a.ts: chat Writer is working on it");
  const away = event("B", "thread.workspace_changed", { workspace: "/other", previous: "/w", by: "owner" });
  expect(renderToStaticMarkup(header([...events, away], "B"))).toBe("");
});
