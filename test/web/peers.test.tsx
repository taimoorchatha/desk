import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { PeerStep } from "../../src/web/packages/peers/messages.tsx";
import { createStore, StoreContext } from "../../src/web/store.ts";
import type { EventData, PeerPending, StoredEvent } from "../../src/types.ts";

afterEach(() => delete (globalThis as any).location);

let cursor = 0;
function event(thread: string, type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at, epoch: 0, data, cursor };
}

const created = (thread: string, title: string, workspace: string) =>
  event(thread, "thread.created", { title, model: "m", effort: "medium", system: "s", workspace });
const sender = { title: "Planner", workspace: "/w/one", provider: "anthropic", trusted: false };
const chain = { origin: "x0", originThread: "A", hops: 1 };
const question: PeerPending = { message: "m1", kind: "ask", from: { thread: "A", call: "call1" }, sender, text: "What are you on?", ...chain };
const released = (message: string) => ({ text: `[desk] Chat A asks you a question, message ${message}.`, clientId: `peer-${message}`, from: { peer: message } });

function storeWith(events: StoredEvent[]) {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  return store;
}

function renderChat(events: StoredEvent[], thread: string): string {
  (globalThis as any).location = { hash: `#t-${thread}` };
  return renderToStaticMarkup(<App store={storeWith(events)} />);
}

test("a waiting message shows as waiting, and once released as another chat's bubble with its id and workspace, never the owner's", () => {
  const before = [created("A", "Planner", "/w/one"), created("B", "Builder", "/w/two"), event("B", "peer.pending", question)];
  expect(renderChat(before, "B")).toContain("A message from chat Planner waits until this chat is free");

  const html = renderChat([...before, event("B", "msg.user", released("m1"))], "B");
  expect(html).not.toContain("waits until this chat is free");
  expect(html).not.toContain('class="msg user"');
  expect(html).not.toContain("[desk] Chat A asks you");
  expect(html).toContain('class="msg peer"');
  expect(html).toContain('Question from <a href="#t-A">chat Planner</a>');
  expect(html).toContain('<span class="peer-meta">A · /w/one</span>');
  expect(html).toContain("What are you on?");
});

test("the asker's step names the chat it asked and says when it's answered, and the answer quotes the question", () => {
  const started: EventData["tool.started"] = {
    executionId: "x0", callId: "call1", name: "ask_chat", input: { chat: "B", question: "What are you on?" }, title: "ask chat B", kind: "other",
  };
  const ended: EventData["tool.ended"] = { executionId: "x0", callId: "call1", status: "completed", output: "Asked chat", ms: 1 };
  const events = [created("A", "Planner", "/w/one"), created("B", "Builder", "/w/two"), event("B", "peer.pending", question)];
  const step = (all: StoredEvent[]) =>
    renderToStaticMarkup(
      <StoreContext.Provider value={storeWith(all)}>
        <PeerStep started={started} ended={ended} />
      </StoreContext.Provider>,
    );
  expect(step(events)).toContain("asked chat Builder");
  expect(step(events)).toContain("waiting for an answer");

  const answer: PeerPending = { ...question, message: "m2", kind: "answer", from: { thread: "B" }, sender: { ...sender, title: "Builder", workspace: "/w/two" }, inReplyTo: "m1", text: "Answer from chat: the parser" };
  const answered = [...events, event("B", "peer.answered", { message: "m1" }), event("A", "peer.pending", answer), event("A", "msg.user", released("m2"))];
  expect(step(answered)).toContain("answered");
  expect(step(answered)).toContain("Show the answer");

  const html = renderChat(answered, "A");
  expect(html).toContain('id="answer-m1"');
  expect(html).toContain('Answer from <a href="#t-B">chat Builder</a>');
  expect(html).toContain("Your question: What are you on?");
});

test("desk's note to the owner shows in both chats as text, and the rewind's note to the model doesn't", () => {
  const note = 'The command run by chat "B" (b) changed <b>x.txt</b>. Rewind can undo it.';
  const events = [
    created("A", "Planner", "/w/one"),
    created("B", "Builder", "/w/one"),
    event("A", "msg.system", { text: note, shown: true }),
    event("B", "msg.system", { text: note, shown: true }),
    event("B", "msg.system", { text: "The owner rewound workspace files to before step 1." }),
  ];
  const escaped = "The command run by chat &quot;B&quot; (b) changed &lt;b&gt;x.txt&lt;/b&gt;. Rewind can undo it.";
  expect(renderChat(events, "A")).toContain(`<div class="msg notice">${escaped}</div>`);
  expect(renderChat(events, "B")).toContain(`<div class="msg notice">${escaped}</div>`);
  expect(renderChat(events, "B")).not.toContain("The owner rewound");
});
