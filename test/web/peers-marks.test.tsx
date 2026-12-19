import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { PeerHeader } from "../../src/web/packages/peers/marks.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import type { PeerPending, StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(thread: string, type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at, epoch: 0, data, cursor };
}

const tools = [{ name: "read_message", input_schema: { type: "object" } }];
const created = (thread: string, title: string) =>
  event(thread, "thread.created", { title, model: "m", effort: "medium", system: "s", workspace: "/w", tools });
const sender = { title: "Asker", workspace: "/w", provider: "anthropic", trusted: false };
const ask: PeerPending = { message: "m1", kind: "ask", from: { thread: "A", call: "c1" }, sender, text: "hi", origin: "x0", originThread: "A", hops: 1 };

function storeWith(events: StoredEvent[]) {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  return store;
}

test("the sidebar marks a chat that asked and waits, and one with a message waiting, until the answer is in", () => {
  (globalThis as any).location = { hash: "" };
  const events = [created("A", "Asker"), created("B", "Builder"), event("B", "peer.pending", ask)];
  const html = renderToStaticMarkup(<App store={storeWith(events)} />);
  expect(html).toMatch(/>Asker(<span class="thread-folder"[^<]*<\/span>)?<\/a>.*?>asking<\/span>/);
  expect(html).toMatch(/>Builder(<span class="thread-folder"[^<]*<\/span>)?<\/a>.*?>1 waiting<\/span>/);

  const done = [...events, event("B", "msg.user", { text: "[desk]", clientId: "peer-m1", from: { peer: "m1" } }), event("B", "peer.answered", { message: "m1" })];
  const after = renderToStaticMarkup(<App store={storeWith(done)} />);
  expect(after).not.toContain("asking</span>");
  expect(after).not.toContain("waiting</span>");
});

test("a chat whose note waits elsewhere is marked sent, and one with an open question too is marked asking", () => {
  (globalThis as any).location = { hash: "" };
  const note: PeerPending = { ...ask, message: "m3", kind: "send" };
  const events = [created("A", "Asker"), created("B", "Builder"), event("B", "peer.pending", note)];
  const html = renderToStaticMarkup(<App store={storeWith(events)} />);
  expect(html).toMatch(/>Asker(<span class="thread-folder"[^<]*<\/span>)?<\/a>.*?>sent<\/span>/);
  expect(html).not.toContain(">asking</span>");

  const both = renderToStaticMarkup(<App store={storeWith([...events, event("B", "peer.pending", ask)])} />);
  expect(both).toMatch(/>Asker(<span class="thread-folder"[^<]*<\/span>)?<\/a>.*?>asking<\/span>/);
  expect(both).not.toContain(">sent</span>");

  const takenIn = event("B", "msg.user", { text: "[desk]", clientId: "peer-m3", from: { peer: "m3" } });
  expect(renderToStaticMarkup(<App store={storeWith([...events, takenIn])} />)).not.toContain(">sent</span>");
});

const posted: { url: string; body: unknown }[] = [];
const realFetch = globalThis.fetch;
afterEach(() => {
  delete (globalThis as any).location;
  globalThis.fetch = realFetch;
});

function propsOf(node: any): any {
  return node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
}

function find(root: any, match: (node: any) => boolean): any {
  if (match(root)) return root;
  for (const child of root.childNodes ?? []) {
    const found = find(child, match);
    if (found) return found;
  }
  return undefined;
}

test("the header mutes the chat and removes a pair through the peers route", async () => {
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    posted.push({ url, body: JSON.parse(String(init.body)) });
    return Response.json({ ok: true });
  }) as typeof fetch;
  const store = storeWith([created("A", "Asker"), created("C", "Elsewhere"), event("A", "peer.paired", { target: "C" })]);
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    const header = <StoreContext.Provider value={store}><PeerHeader thread="A" /></StoreContext.Provider>;
    await act(async () => root.render(header));
    expect(dom.container.textContent).toContain("Messages chat Elsewhere without asking");
    const checkbox = find(dom.container, (node) => node.tagName === "input");
    await act(async () => propsOf(checkbox).onChange({ target: { checked: true } }));
    const remove = find(dom.container, (node) => node.tagName === "button" && node.textContent === "Remove");
    await act(async () => propsOf(remove).onClick());
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
  expect(posted).toEqual([
    { url: "/api/threads/A/peers", body: { mute: true } },
    { url: "/api/threads/A/peers", body: { unpair: "C" } },
  ]);
});

const stops = (all: StoredEvent[], thread = "A") => {
  (globalThis as any).location = { hash: `#t-${thread}` };
  return renderToStaticMarkup(<App store={storeWith(all)} />).match(/>Stop<\/button>/g)?.length ?? 0;
};
const begun = (thread: string, executionId: string) => [
  event(thread, "execution.started", { executionId }),
  event(thread, "execution.ended", { executionId, outcome: "done" }),
];

test("a chat whose question is still out keeps one Stop button while idle, and none once it's answered", () => {
  const events = [created("A", "Asker"), created("B", "Builder"), ...begun("A", "x0"), event("B", "peer.pending", ask)];
  expect(stops(events)).toBe(1);
  const takenIn = event("B", "msg.user", { text: "[desk]", clientId: "peer-m1", from: { peer: "m1" } });
  expect(stops([...events, takenIn, event("B", "peer.answered", { message: "m1" })])).toBe(0);
});

// Stop reaches only the chain of the chat's latest work, so the button shows
// only while that chain has something waiting or running.
test("Stop shows only while the latest origin's work waits or runs", () => {
  const events = [created("A", "Asker"), created("B", "Builder"), ...begun("A", "x0"), event("B", "peer.pending", ask)];
  expect(stops([...events, ...begun("A", "x2")])).toBe(0);

  const takenIn = event("B", "msg.user", { text: "[desk]", clientId: "peer-m1", from: { peer: "m1" } });
  const working = [...events, takenIn, event("B", "execution.started", { executionId: "y1", peer: { ...ask, sender: "A" } })];
  expect(stops(working)).toBe(1);
  const worked = [...working, event("B", "execution.ended", { executionId: "y1", outcome: "done" })];
  expect(stops(worked)).toBe(0);

  const relay: PeerPending = { ...ask, message: "m2", from: { thread: "B", call: "c2" }, hops: 2 };
  expect(stops([...worked, created("C", "Checker"), event("C", "peer.pending", relay)], "B")).toBe(0);
});

// As the server counts a pair: the owner approved two folders, not wherever either chat goes next.
test("the paired list keeps a pair only while both chats are in the folders it was made for", () => {
  const chats = [created("A", "Asker"), created("C", "Elsewhere")];
  const listed = (events: StoredEvent[]) => {
    const store = storeWith([...chats, ...events]);
    return renderToStaticMarkup(<StoreContext.Provider value={store}><PeerHeader thread="A" /></StoreContext.Provider>);
  };
  const move = (thread: string, workspace: string, previous: string) => event(thread, "thread.workspace_changed", { workspace, previous, by: "owner" });
  const named = event("A", "peer.paired", { target: "C", workspaces: { sender: "/w", target: "/w" } });
  expect(listed([named])).toContain("Messages chat Elsewhere without asking");
  const away = move("C", "/w2", "/w");
  expect(listed([named, away])).not.toContain("without asking");
  expect(listed([named, away, move("C", "/w", "/w2")])).toContain("without asking");

  const older = event("A", "peer.paired", { target: "C" });
  expect(listed([older])).toContain("without asking");
  expect(listed([older, move("A", "/w2", "/w")])).not.toContain("without asking");
});
