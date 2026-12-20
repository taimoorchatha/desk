// The chat view's polish: a button back to the newest message, your own send
// always in view, times on hover, an empty thread that says where it works,
// and finished replies announced to screen readers, one at a time.
import { expect, test } from "bun:test";
import { act } from "react";
import "../../src/web/packages/index.ts";
import { Chat } from "../../src/web/packages/chat-view/chat.tsx";
import { timeOf } from "../../src/web/packages/chat.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import type { StoredEvent } from "../../src/types.ts";
import { installDom } from "./dom.ts";

let cursor = 0;
function event(type: string, data: unknown): StoredEvent {
  cursor += 1;
  const at = `${String(1_765_000_000_000 + cursor).padStart(13, "0")}-000000`;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread: "t1", type, v: 1, at, epoch: 0, data, cursor };
}
const created = () => event("thread.created", { title: "T", model: "m", effort: "medium", system: "s", workspace: "/home/me/project" });
const owners = (text: string) => event("msg.user", { text, clientId: `c${cursor}` });
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const reply = (text: string) => event("msg.assistant", { executionId: "x", model: "m", content: [{ type: "text", text }], stopReason: "end_turn", usage });

const reactProps = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];

function find(node: any, matches: (node: any) => boolean): any {
  if (node.nodeType === 1 && matches(node)) return node;
  for (const child of node.childNodes) {
    const found = find(child, matches);
    if (found) return found;
  }
  return null;
}

type Mounted = { container: any; store: Store; messages: any; scrolls: () => number; scrollUp(): void; add(e: StoredEvent, grows?: boolean): Promise<void> };

async function mounted(events: StoredEvent[], check: (chat: Mounted) => Promise<void>) {
  const store = createStore();
  for (const e of events) store.apply({ type: "event", event: e });
  store.apply({ type: "synced", cursor });
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    const chat = (
      <StoreContext.Provider value={store}>
        <Chat store={store} thread="t1" autoFocus={false} />
      </StoreContext.Provider>
    );
    await act(async () => root.render(chat));
    const messages = find(dom.container, (node) => node.attributes.class === "messages");
    // The chat scrolls to the end by setting the message box's own scrollTop.
    let scrolled = 0;
    Object.defineProperty(messages, "scrollTop", { set: () => void (scrolled += 1), get: () => 0 });
    // The fake DOM has no layout, so each added event grows the list unless told it draws nothing.
    messages.scrollHeight = 5000;
    const onScroll = (top: number) => reactProps(messages).onScroll({ currentTarget: { scrollHeight: 5000, scrollTop: top, clientHeight: 500 } });
    await check({
      container: dom.container,
      store,
      messages,
      scrolls: () => scrolled,
      scrollUp: () => act(async () => onScroll(0)),
      add: (e, grows = true) => {
        if (grows) messages.scrollHeight += 100;
        return act(async () => store.apply({ type: "event", event: e }));
      },
    } as Mounted);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
  }
}

const jumpButton = (container: any) => find(container, (node) => node.nodeName === "BUTTON" && node.textContent === "New messages ↓");

test("New messages shows only when scrolled up as content arrives, and jumps to the end", async () => {
  await mounted([created(), owners("hi")], async (chat) => {
    await chat.add(reply("at the bottom"));
    expect(jumpButton(chat.container)).toBeNull();

    await chat.scrollUp();
    await chat.add(reply("while scrolled up"));
    const button = jumpButton(chat.container);
    expect(button).not.toBeNull();

    const before = chat.scrolls();
    await act(async () => reactProps(button).onClick());
    expect(chat.scrolls()).toBe(before + 1);
    expect(jumpButton(chat.container)).toBeNull();
  });
});

test("scrolled up, a rename or a redaction draws nothing below, so New messages stays hidden", async () => {
  const question = owners("hi");
  await mounted([created(), question, reply("yo")], async (chat) => {
    await chat.scrollUp();
    await chat.add(event("thread.renamed", { title: "Renamed" }), false);
    await chat.add(event("event.redacted", { target: question.id }), false);
    expect(jumpButton(chat.container)).toBeNull();

    await chat.add(reply("a real reply"));
    expect(jumpButton(chat.container)).not.toBeNull();
  });
});

test("scrolled up, your own message scrolls to the end and a new reply doesn't", async () => {
  await mounted([created(), owners("hi")], async (chat) => {
    await chat.scrollUp();
    const before = chat.scrolls();
    await chat.add(reply("a reply"));
    expect(chat.scrolls()).toBe(before);

    await chat.add(owners("my next question"));
    expect(chat.scrolls()).toBe(before + 1);
    expect(jumpButton(chat.container)).toBeNull();
  });
});

test("each message shows its time on hover", async () => {
  const start = created();
  const question = owners("when?");
  const answer = reply("now");
  await mounted([start, question, answer], async (chat) => {
    const titleOf = (text: string) => reactProps(find(chat.messages, (node) => reactProps(node)?.title && node.textContent.includes(text))).title;
    expect(titleOf("when?")).toBe(timeOf(question.at));
    expect(titleOf("now")).toBe(timeOf(answer.at));
    expect(timeOf(question.at)).toBe(new Date(1_765_000_000_000 + question.cursor).toLocaleString());
  });
});

test("an empty thread names its folder and gives two example prompts, until the first message", async () => {
  await mounted([created()], async (chat) => {
    const empty = () => find(chat.messages, (node) => node.attributes.class === "msg empty-thread");
    expect(empty().textContent).toContain("This chat works in /home/me/project.");
    expect(find(empty(), (node) => node.nodeName === "UL").childNodes).toHaveLength(2);

    await chat.add(owners("first"));
    expect(empty()).toBeNull();
  });
});

const announcer = (container: any) => find(container, (node) => node.attributes.class === "chat-announcer");

test("only a finished reply that arrives while the chat is open is announced", async () => {
  await mounted([], async (chat) => {
    // The whole history in one go, as on a page load before the first sync.
    await act(async () => {
      for (const e of [created(), owners("hi"), reply("old answer")]) chat.store.apply({ type: "event", event: e });
    });
    expect(chat.messages.attributes.role).toBeUndefined();
    expect(chat.messages.attributes["aria-live"]).toBeUndefined();
    expect(announcer(chat.container).textContent).toBe("");

    await chat.add(owners("next"));
    await chat.add(event("execution.started", { executionId: "x" }));
    await act(async () => chat.store.apply({ type: "live.text", thread: "t1", executionId: "x", delta: "Hel" }));
    await chat.add(thinkingReply("a step"));
    expect(announcer(chat.container).textContent).toBe("");

    const answer = reply("Hello there");
    await chat.add(answer);
    expect(announcer(chat.container).attributes["aria-live"]).toBe("polite");
    expect(announcer(chat.container).textContent).toBe("Hello there");

    await chat.add(event("event.redacted", { target: answer.id, reason: "secret" }), false);
    expect(announcer(chat.container).textContent).not.toContain("Hello there");
  });
});

const thinkingReply = (thinking: string, text?: string) => {
  const content: unknown[] = [{ type: "thinking", thinking, signature: "sig" }];
  if (text) content.push({ type: "text", text });
  else content.push({ type: "tool_use", id: `k${cursor}`, name: "read_file", input: {} });
  return event("msg.assistant", { executionId: "x", model: "m", content, stopReason: text ? "end_turn" : "tool_use", usage });
};

test("Show thinking opens a reply's thinking, as text and never as HTML", async () => {
  await mounted([created(), owners("hi"), thinkingReply("tool plan"), thinkingReply("<b>final plan</b>", "Done.")], async (chat) => {
    // A tool step's thinking draws no row of its own, so it can't land apart from its folded step.
    const toggles = () => chat.messages.childNodes.flatMap((row: any) => find(row, (node) => node.attributes.class === "show-thinking") ?? []);
    expect(toggles().map((node: any) => node.textContent)).toEqual(["Show thinking"]);
    expect(chat.messages.textContent).not.toContain("plan");

    await act(async () => reactProps(toggles()[0]).onClick());
    const shown = find(chat.messages, (node) => node.attributes.class === "thinking");
    expect(shown.textContent).toBe("<b>final plan</b>");
    expect(find(shown, (node) => node.nodeName === "B")).toBeNull();
    expect(chat.messages.textContent).not.toContain("tool plan");
    expect(toggles()[0].textContent).toBe("Hide thinking");

    await act(async () => reactProps(toggles()[0]).onClick());
    expect(chat.messages.textContent).not.toContain("plan");
  });
});
