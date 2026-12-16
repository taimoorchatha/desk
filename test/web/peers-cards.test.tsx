import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PeerApproval } from "../../src/web/packages/peers/cards.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import type { EventData, StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(thread: string, type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at, epoch: 0, data, cursor };
}

const created = (thread: string, title: string, workspace: string) =>
  event(thread, "thread.created", { title, model: "m", effort: "medium", system: "s", workspace });
const chats = [created("A", "Planner", "/w/one"), created("B", "Builder", "/w/two")];
const base = { executionId: "x1", callId: "c1", askId: "k1", asks: [] };
const started = (name: string, input: unknown) =>
  event("A", "tool.started", { executionId: "x1", callId: "c1", name, input, title: name, kind: "other" });

function card(asked: StoredEvent, rest: StoredEvent[] = []) {
  const store = createStore();
  const events = [...chats, ...rest, asked];
  for (const each of events) store.apply({ type: "event", event: each });
  const thread = events.filter((each) => each.thread === asked.thread);
  return (
    <StoreContext.Provider value={store}>
      <PeerApproval event={asked} events={thread} store={store} />
    </StoreContext.Provider>
  );
}

test("a call another chat's message caused says so, focuses Deny, and has no Always", () => {
  const peer = { sender: "A", title: "Planner", workspace: "/w/one", trusted: false };
  const data: EventData["perm.asked"] = { ...base, tool: "run_command", reason: "A message from another chat caused this run_command.", summary: "curl -sI https://example.com", peer, once: true };
  const html = renderToStaticMarkup(card(event("B", "perm.asked", data)));
  expect(html).toContain("Caused by a message from chat Planner (A, workspace /w/one, untrusted)");
  expect(html).toContain("curl -sI https://example.com");
  expect(html).toContain("Allow for this command");
  expect(html).not.toContain("Always");
  expect(html).toContain('<button autofocus="">Deny</button>');
});

test("the pair card shows both chats, the message, and for a question where the answer goes", () => {
  const data: EventData["perm.asked"] = { ...base, tool: "peer", reason: "", summary: "What are you working on?", pairs: [{ sender: "A", target: "B" }] };
  const html = renderToStaticMarkup(card(event("A", "perm.asked", data), [started("ask_chat", { chat: "B", question: "x" })]));
  expect(html).toContain("<strong>this chat (A, workspace /w/one, anthropic, untrusted)</strong> wants to ask <strong>chat Builder (B, workspace /w/two, anthropic, untrusted)</strong>");
  expect(html).toContain("<pre>What are you working on?</pre>");
  expect(html).toContain("goes back to <strong>this chat");
  expect(html).toContain(">Always for this pair</button>");
});

test("listing every chat can only be allowed once, and an ask from no chat is left to the safety card", () => {
  const all: EventData["perm.asked"] = { ...base, tool: "list_chats", reason: "every title", summary: "list every chat", once: true };
  const html = renderToStaticMarkup(card(event("A", "perm.asked", all)));
  expect(html).toContain("list every chat");
  expect(html).not.toContain("Always");
  const plain: EventData["perm.asked"] = { ...base, tool: "run_command", reason: "network", summary: "curl x", asks: ["network"] };
  expect(renderToStaticMarkup(card(event("A", "perm.asked", plain)))).toBe("");
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("a card posts the owner's answer to its own thread's ask", async () => {
  const posted: { url: string; body: unknown }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    posted.push({ url, body: JSON.parse(String(init.body)) });
    return Response.json({ ok: true });
  }) as typeof fetch;
  const data: EventData["perm.asked"] = { ...base, tool: "peer", reason: "", summary: "hello", pairs: [{ sender: "A", target: "B" }] };
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(card(event("A", "perm.asked", data))));
    const answers = dom.container.childNodes[0].childNodes.find((node: any) => node.attributes?.class === "approval-answers");
    const always = answers.childNodes.find((node: any) => node.textContent === "Always for this pair");
    await act(async () => always[Object.keys(always).find((key) => key.startsWith("__reactProps"))!].onClick());
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
  expect(posted).toEqual([{ url: "/api/threads/A/permissions/k1", body: { decision: "allow_always" } }]);
});

test("the pair card shows the folders the ask pinned, and a chat's folder now when it pinned none", () => {
  const moved = event("B", "thread.workspace_changed", { workspace: "/w/three", previous: "/w/two", by: "owner" });
  const pinned = { sender: "A", target: "B", workspaces: { sender: "/w/one", target: "/w/two" } };
  const ask = (pairs: unknown) => ({ ...base, tool: "peer", reason: "", summary: "hi", pairs });
  const html = renderToStaticMarkup(card(event("A", "perm.asked", ask([pinned])), [moved]));
  expect(html).toContain("chat Builder (B, workspace /w/two, anthropic, untrusted)");
  const unpinned = renderToStaticMarkup(card(event("A", "perm.asked", ask([{ sender: "A", target: "B" }])), [moved]));
  expect(unpinned).toContain("chat Builder (B, workspace /w/three, anthropic, untrusted)");
});
