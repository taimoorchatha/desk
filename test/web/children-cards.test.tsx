// The parent's start_chat and read_chat cards, and the ask of a chat it waits on.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { EventData, StoredEvent } from "../../src/types.ts";
import { ReadChatCard, StartChatCard, WaitingAsk } from "../../src/web/packages/children/cards.tsx";
import { peers } from "../../src/web/packages/peers/package.ts";
import { approvals } from "../../src/web/packages/safety/approvals.tsx";
import { registeredIds, registerPackages, unregister } from "../../src/web/slots.tsx";
import { createStore, StoreContext, TabThreadContext } from "../../src/web/store.ts";
import { answered, created, event, find, findAll, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

// The cards that draw an ask in a chat's own timeline. Registering one twice
// would leave an error in failedPackages for later files, so only the missing
// ones are added, and taken away again at the end.
const added = [approvals, peers].filter((each) => !registeredIds().includes(each.id));
registerPackages(added);
afterAll(() => {
  for (const each of added) unregister(each.id);
});

function storeWith(events: StoredEvent[]) {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  store.apply({ type: "synced", cursor: store.get().cursor });
  return store;
}
type Store = ReturnType<typeof storeWith>;

const started = (name: string, input: object, callId = "c1"): EventData["tool.started"] => ({ executionId: "x1", callId, name, input, title: `start chat "Count lines"`, kind: "other" });
const ended = (output: string, status: EventData["tool.ended"]["status"] = "completed"): EventData["tool.ended"] => ({ executionId: "x1", callId: "c1", status, output, ms: 1 });
const modelChild = (id: string, title: string, call = "c1") =>
  created(id, title, { model: "glm-5.4", parent: { thread: "a", by: "model", call, execution: "x1", depth: 1, budget: 500000 } });
const askIn = (thread: string, askId: string, tool = "run_command", once?: true) =>
  event(thread, "perm.asked", { executionId: "y", callId: "k", askId, tool, reason: "It needs the network.", summary: "curl -sI https://example.com", asks: [], once });

// Drawn in chat a's tab, as the chat view draws a tool card.
const draw = (store: Store, node: React.ReactNode, tab = "a") =>
  renderToStaticMarkup(<StoreContext.Provider value={store}><TabThreadContext.Provider value={tab}>{node}</TabThreadContext.Provider></StoreContext.Provider>);

test("start_chat's card names the chat it started, its model and that it runs, with a link to open it", () => {
  const store = storeWith([created("a", "Parent"), modelChild("b", "Count lines"), event("b", "execution.started", { executionId: "y" })]);
  const html = draw(store, <StartChatCard started={started("start_chat", { task: "count" })} ended={ended("Started chat")} />);
  expect(html).toContain('↳ Started &quot;Count lines&quot; · glm-5.4 · running · <a href="#t-b">Open</a>');
});

test("a chat from another call isn't this card's, and a refused call says why", () => {
  const store = storeWith([created("a", "Parent"), modelChild("b", "Count lines", "other-call")]);
  const html = draw(store, <StartChatCard started={started("start_chat", { task: "count" })} ended={ended("Chats nest at most 3 deep.", "error")} />);
  expect(html).toContain("Chats nest at most 3 deep.");
  expect(html).toContain("failed");
  expect(html).not.toContain("#t-b");
});

test("a follow-up names the chat it gave the task to, and one that asks says it needs you", () => {
  const store = storeWith([created("a", "Parent"), modelChild("b", "Count lines", "c0"), askIn("b", "k1")]);
  const html = draw(store, <StartChatCard started={started("start_chat", { task: "again", chat: "b" })} />);
  expect(html).toContain("Gave &quot;Count lines&quot; its next task · glm-5.4 · needs you");
});

test("a refused follow-up says it failed and why, though the chat is found", () => {
  const store = storeWith([created("a", "Parent"), modelChild("b", "Count lines", "c0"), event("b", "execution.started", { executionId: "y" })]);
  const refusal = "Chat b is still working. Read its reply with read_chat {wait: true}, then give it the next task.";
  const html = draw(store, <StartChatCard started={started("start_chat", { task: "again", chat: "b" })} ended={ended(refusal, "error")} />);
  expect(html).toBe('<div class="step child-card failed">↳ Couldn&#x27;t give &quot;Count lines&quot; its next task: Chat b is still working. Read its reply with read_chat {wait: true}, then give it the next task.</div>');
  const foreign = draw(store, <StartChatCard started={started("start_chat", { task: "do it", chat: "z" })} ended={ended("This chat didn't start chat z.", "error")} />);
  expect(foreign).toContain("↳ Couldn&#x27;t give chat z its next task: This chat didn&#x27;t start chat z.");
});

test("read_chat's card folds the report under how the chat ended", () => {
  const store = storeWith([created("a", "Parent"), modelChild("b", "Count lines")]);
  const report = 'Reply from chat "Count lines" (b): done, 2 steps, 3k tokens\n\n42 lines';
  const html = draw(store, <ReadChatCard started={started("read_chat", { chat: "b" })} ended={ended(report)} />);
  expect(html).toContain("<summary>↳ Read &quot;Count lines&quot; · done, 2 steps, 3k tokens</summary>");
  expect(html).toContain("42 lines</pre>");
  expect(draw(store, <ReadChatCard started={started("read_chat", { chat: "b", wait: true })} />)).toContain("↳ Waiting for &quot;Count lines&quot;…");
});

test("a chat this one never started is named by its id only, with no link and no ask", async () => {
  const store = storeWith([created("a", "Parent"), created("z", "Owner's private chat"), askIn("z", "kz")]);
  const read = started("read_chat", { chat: "z", wait: true });
  const html = draw(store, <ReadChatCard started={read} />);
  expect(html).toContain("Waiting for chat z…");
  expect(html).not.toContain("private");
  expect(html).not.toContain("#t-z");

  const call = event("a", "tool.started", read);
  await mountAsk(store, call, [call]);
  expect(dom.container.textContent).toBe("");
});

test("a branch's timeline knows the chats a call it inherited started, and no other branch's", () => {
  const parent = created("a", "Parent");
  const ask = event("a", "msg.user", { text: "count", clientId: "m1" });
  const reply = event("a", "msg.assistant", { executionId: "x0", content: [{ type: "tool_use", id: "c0", name: "start_chat", input: { task: "count" } }] });
  const call = event("a", "tool.started", started("start_chat", { task: "count" }, "c0"));
  const end = event("a", "tool.ended", { ...ended("Started chat"), callId: "c0" });
  const store = storeWith([
    parent,
    ask,
    reply,
    call,
    end,
    created("a2", "Branch", { branch: { chat: "a", from: "a", after: reply.id, through: end.id } }),
    created("a3", "Other branch", { branch: { chat: "a", from: "a", after: ask.id, through: ask.id } }),
    modelChild("b", "Count lines", "c0"),
  ]);
  const read = <ReadChatCard started={started("read_chat", { chat: "b", wait: true })} />;
  expect(draw(store, read, "a2")).toContain("Waiting for &quot;Count lines&quot;…");
  expect(draw(store, read, "a3")).toContain("Waiting for chat b…");
});

let dom: ReturnType<typeof installDom>;
let root: any;
const realFetch = globalThis.fetch;
let posted: { url: string; body: any }[] = [];
beforeEach(() => {
  posted = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    posted.push({ url, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true });
  }) as typeof fetch;
});
afterEach(async () => {
  await act(async () => root?.unmount());
  dom?.uninstall();
  globalThis.fetch = realFetch;
});

async function mountAsk(store: Store, call: StoredEvent, events: StoredEvent[]) {
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () => root.render(<StoreContext.Provider value={store}><WaitingAsk event={call} events={events} store={store} /></StoreContext.Provider>));
}

const buttons = () => findAll(dom.container, (node) => node.tagName === "button");

test("while the parent waits, the chat's ask shows under it, and Allow answers through that chat's route", async () => {
  const store = storeWith([created("a", "Parent"), modelChild("b", "Count lines"), askIn("b", "k1")]);
  const call = event("a", "tool.started", started("start_chat", { task: "count", wait: true }));
  await mountAsk(store, call, [call]);
  expect(dom.container.textContent).toContain('"Count lines" asks · Open');
  expect(dom.container.textContent).toContain("run_command needs your approval. It needs the network.");
  expect(dom.container.textContent).toContain("curl -sI https://example.com");
  const allow = find(dom.container, (node) => node.tagName === "button" && node.textContent === "Allow for this command");
  await act(async () => reactProps(allow).onClick());
  expect(posted).toEqual([{ url: "/api/threads/b/permissions/k1", body: { decision: "allow_once" } }]);
});

test("each ask keeps its own card: an answered one stays greyed in place, so a second click can't answer the next", async () => {
  const store = storeWith([created("a", "Parent"), modelChild("b", "Count lines")]);
  const call = event("a", "tool.started", started("start_chat", { task: "count", wait: true }));
  const k1 = event("b", "perm.asked", { executionId: "y", callId: "k1", askId: "k1", tool: "run_command", reason: "No rule allows it.", summary: "ls build", asks: [] });
  store.apply({ type: "event", event: k1 });
  await mountAsk(store, call, [call]);
  await act(async () => reactProps(buttons()[0]).onClick());
  await act(async () => store.apply({ type: "event", event: event("b", "perm.answered", { askId: "k1", decision: "allow_once" }) }));
  const k2 = event("b", "perm.asked", { executionId: "y", callId: "k2", askId: "k2", tool: "run_command", reason: "No rule allows it.", summary: "rm -rf ~/work", asks: [] });
  await act(async () => store.apply({ type: "event", event: k2 }));

  expect(dom.container.textContent!.indexOf("ls build")).toBeLessThan(dom.container.textContent!.indexOf("rm -rf ~/work"));
  expect(dom.container.textContent).toContain("Allowed once");
  // A browser fires no click on a disabled button, so the first card's buttons take none.
  const [first, , , next] = buttons();
  expect(reactProps(first).disabled).toBe(true);
  expect(reactProps(next).disabled).toBe(false);
  expect(posted.map((each) => each.url)).toEqual(["/api/threads/b/permissions/k1"]);
});

test("a message to another chat shows the pair card, and a network ask says Always allows the network", async () => {
  const pairs = [
    { sender: "b", target: "x", workspaces: { sender: "/w", target: "/other" } },
    { sender: "a", target: "x", workspaces: { sender: "/w", target: "/other" } },
  ];
  const first = [created("a", "Parent"), modelChild("b", "Count lines"), created("x", "Other", { workspace: "/other" })];
  const peerAsk = event("b", "perm.asked", { executionId: "y", callId: "k", askId: "p1", tool: "peer", reason: "It wants to message another chat.", summary: "hello", asks: [], pairs });
  const netAsk = event("b", "perm.asked", { executionId: "y", callId: "k2", askId: "n1", tool: "run_command", reason: "It needs the network.", summary: "curl", asks: ["network"] });
  const store = storeWith([...first, peerAsk, netAsk]);
  const call = event("a", "tool.started", started("start_chat", { task: "count", wait: true }));
  await mountAsk(store, call, [call]);
  const labels = buttons().map((node) => node.textContent);
  expect(labels).toContain("Always for this pair");
  expect(labels).toContain("Always allow network in this chat");
  expect(labels).not.toContain("Always in that chat");
});

test("an ask that allows only once has no Always, and an ended call shows no ask", async () => {
  const store = storeWith([created("a", "Parent"), modelChild("b", "Count lines"), askIn("b", "k1", "start_chat", true)]);
  const call = event("a", "tool.started", started("start_chat", { task: "count", wait: true }));
  await mountAsk(store, call, [call]);
  const labels = findAll(dom.container, (node) => node.tagName === "button").map((node) => node.textContent);
  expect(labels).toEqual(["Allow once", "Deny"]);
  await act(async () => root.unmount());

  const end = event("a", "tool.ended", ended("Started chat"));
  await mountAsk(store, call, [call, end]);
  expect(dom.container.textContent).toBe("");
});

test("another tool's call never shows an ask", async () => {
  const store = storeWith([created("a", "Parent"), modelChild("b", "Count lines"), askIn("b", "k1")]);
  const call = event("a", "tool.started", started("run_command", { chat: "b" }));
  await mountAsk(store, call, [call]);
  expect(dom.container.textContent).toBe("");
});

test("the children package fills both tools' cards", async () => {
  const { children } = await import("../../src/web/packages/children/index.ts");
  const tools = [children.slots!["tool.renderer"]].flat().map((each: any) => each.name);
  expect(tools).toEqual(["start_chat", "read_chat"]);
});
