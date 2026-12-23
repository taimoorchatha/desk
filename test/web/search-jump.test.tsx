// A search hit opens its chat at the message: a long chat shows the rows
// around it, not its newest, and scrolls the message into view with the
// words marked; a record loads the page around it.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToString } from "react-dom/server";
import "../../src/web/packages/index.ts";
import type { StoredEvent } from "../../src/types.ts";
import { jumpDone, jumpTo as askJump, useJump, wordsIn, type Jump } from "../../src/web/jump.ts";
import { Chat } from "../../src/web/packages/chat-view/chat.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { created, event, find, findAll, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

// Every row is drawn at this height in the list's content, so a box scrolled
// to `scrollTop` sees it at ROW_Y - scrollTop.
const ROW_Y = 1000;
const BOX_HEIGHT = 600;

let dom: ReturnType<typeof installDom>;
const realFetch = globalThis.fetch;
// Jumps live in a module, so one a failed test left waiting is cleared.
const asked: Jump[] = [];
function jumpTo(jump: Jump) {
  asked.push(jump);
  askJump(jump);
}

// The fake DOM has no layout, so the few calls jump.ts makes are added here.
function addLayout() {
  const proto = Object.getPrototypeOf(dom.container);
  proto.getAttribute = function (name: string) {
    return this.attributes[name] ?? null;
  };
  proto.querySelectorAll = function (selector: string) {
    const name = selector.match(/^\[([\w-]+)\]$/)![1]!;
    return findAll(this, (node) => node !== this && node.attributes?.[name] !== undefined);
  };
  proto.getBoundingClientRect = function () {
    if (String(this.attributes.class).includes("messages")) return { top: 0 };
    let box = this.parentNode;
    while (box && !String(box.attributes?.class).includes("messages")) box = box.parentNode;
    return { top: ROW_Y - (box?.scrollTop ?? 0) };
  };
  proto.clientHeight = BOX_HEIGHT;
  proto.scrollHeight = 50_000;
  proto.scrollTop = 0;
  proto.removeAttribute = function (name: string) {
    delete this.attributes[name];
  };
}

beforeEach(() => {
  (globalThis as any).location = { hash: "" };
  dom = installDom();
  addLayout();
});

afterEach(() => {
  for (const jump of asked.splice(0)) jumpDone(jump);
  const proto = Object.getPrototypeOf(dom.container);
  for (const name of ["getAttribute", "querySelectorAll", "getBoundingClientRect", "clientHeight", "scrollHeight", "scrollTop"]) delete proto[name];
  dom.uninstall();
  delete (globalThis as any).location;
  delete (globalThis as any).CSS;
  delete (globalThis as any).Highlight;
  globalThis.fetch = realFetch;
});

function message(n: number): StoredEvent {
  const data = { text: `[m${String(n).padStart(4, "0")}] about the pangolin`, clientId: `c${n}` };
  return { ...event("t1", "msg.user", data), id: `msg${n}` };
}

function longChat(count: number): Store {
  const store = createStore();
  store.apply({ type: "event", event: created("t1", "Long chat") });
  for (let n = 0; n < count; n++) store.apply({ type: "event", event: message(n) });
  store.apply({ type: "synced", cursor: store.get().cursor });
  return store;
}

const labels = () => (dom.container.textContent as string).match(/\[m\d{4}\]/g) ?? [];
const messagesBox = () => find(dom.container, (node) => node.attributes?.class === "messages");
const marked = () => findAll(dom.container, (node) => node.attributes?.["data-search-hit"] !== undefined);
const button = (text: string) => find(dom.container, (node) => node.tagName === "button" && node.textContent === text);

async function mount(store: Store, thread = "t1") {
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () =>
    root.render(
      <StoreContext.Provider value={store}>
        <Chat store={store} thread={thread} autoFocus={false} />
      </StoreContext.Provider>,
    ),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  return async () => act(async () => root.unmount());
}

const jumpOf = (n: number): Jump => ({ thread: "t1", eventId: `msg${n}`, cursor: 0, words: ["pangolin"] });

test("a hit in a 2,000-message chat shows the rows around its message, marked and in view", async () => {
  const store = longChat(2000);
  jumpTo(jumpOf(300));
  const unmount = await mount(store);
  const shown = labels();
  expect(shown[0]).toBe("[m0200]");
  expect(shown.at(-1)).toBe("[m0400]");
  expect(shown).toHaveLength(201);
  // The message sits a third of the way down the box, not at the end.
  expect(messagesBox().scrollTop).toBe(ROW_Y - BOX_HEIGHT / 3);
  expect(marked().map((row) => row.attributes["data-event"])).toEqual(["msg300"]);
  expect(button("Show earlier messages")).toBeDefined();

  // The rows below come a page at a time, then the newest with the live reply's place.
  await act(async () => reactProps(button("Show later messages")).onClick());
  expect(labels().at(-1)).toBe("[m0600]");
  await unmount();
});

test("a jump in a chat already open moves its window, and is taken only once", async () => {
  const store = longChat(2000);
  const unmount = await mount(store);
  expect(labels()[0]).toBe("[m1800]");
  await act(async () => jumpTo(jumpOf(50)));
  expect(labels()[0]).toBe("[m0000]");
  expect(labels().at(-1)).toBe("[m0150]");
  expect(marked().map((row) => row.attributes["data-event"])).toEqual(["msg50"]);
  expect(renderToString(<Probe />)).toBe("taken");

  // A newer message the owner sends brings the newest rows back.
  await act(async () => store.apply({ type: "event", event: message(2000) }));
  expect(labels().at(-1)).toBe("[m2000]");
  expect(button("New messages ↓")).toBeUndefined();
  await unmount();
});

// Rows below a cut-short window aren't drawn, so a reply there can't make the
// list taller, which is how "New messages" otherwise learns of it.
test("a window cut short by a jump offers the newest rows, and says when a reply lands below", async () => {
  const store = longChat(2000);
  const unmount = await mount(store);
  await act(async () => jumpTo(jumpOf(100)));
  expect(button("Latest messages ↓")).toBeDefined();
  expect(button("New messages ↓")).toBeUndefined();

  const reply = { executionId: "x1", model: "m", content: [{ type: "text", text: "a new reply" }], stopReason: "end_turn", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
  await act(async () => {
    store.apply({ type: "event", event: event("t1", "execution.started", { executionId: "x1" }) });
    store.apply({ type: "event", event: event("t1", "msg.assistant", reply) });
    store.apply({ type: "event", event: event("t1", "execution.ended", { executionId: "x1", outcome: "done" }) });
  });
  expect(button("New messages ↓")).toBeDefined();

  await act(async () => reactProps(button("New messages ↓")).onClick());
  expect(labels().at(-1)).toBe("[m1999]");
  expect(dom.container.textContent).toContain("a new reply");
  expect(button("Show later messages")).toBeUndefined();
  expect(button("New messages ↓")).toBeUndefined();
  expect(button("Latest messages ↓")).toBeUndefined();
  await unmount();
});

test("a hit among the newest rows keeps the window and scrolls to it", async () => {
  const store = longChat(500);
  jumpTo(jumpOf(450));
  const unmount = await mount(store);
  expect(labels()[0]).toBe("[m0300]");
  expect(labels().at(-1)).toBe("[m0499]");
  expect(button("Show later messages")).toBeUndefined();
  expect(messagesBox().scrollTop).toBe(ROW_Y - BOX_HEIGHT / 3);
  await unmount();
});

type FakeRange = { node: any; start: number; end: number };

// The Highlight API's few calls jump.ts makes. Like Chrome, a Highlight made
// with too many ranges at once throws (60k works there, 100k throws).
function fakeHighlights(): FakeRange[] {
  const ranges: FakeRange[] = [];
  (globalThis as any).CSS = { highlights: new Map() };
  (globalThis as any).Highlight = class {
    ranges: unknown[];
    constructor(...given: unknown[]) {
      if (given.length > 60_000) throw new RangeError("Maximum call stack size exceeded");
      this.ranges = given;
    }
    add(range: unknown) {
      this.ranges.push(range);
    }
  };
  (document as any).createRange = () => {
    const range = { node: null as any, start: 0, end: 0, setStart: (node: any, at: number) => Object.assign(range, { node, start: at }), setEnd: (_: any, at: number) => Object.assign(range, { end: at }) };
    ranges.push(range);
    return range;
  };
  return ranges;
}

const Probe = () => <>{useJump("t1") ? "waiting" : "taken"}</>;

// The search box works before the tab's first sync, so a chat can open empty
// and then get its whole history at once, the owner's old messages included.
async function mountBeforeSync(hit: number, count: number) {
  const store = createStore();
  jumpTo(jumpOf(hit));
  const unmount = await mount(store);
  await act(async () => {
    store.apply({ type: "event", event: created("t1", "Long chat") });
    for (let n = 0; n < count; n++) store.apply({ type: "event", event: message(n) });
    store.apply({ type: "synced", cursor: store.get().cursor });
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  return unmount;
}

test("a hit among the newest rows, clicked before the first sync, stays in view", async () => {
  const unmount = await mountBeforeSync(450, 500);
  expect(messagesBox().scrollTop).toBe(ROW_Y - BOX_HEIGHT / 3);
  expect(marked().map((row) => row.attributes["data-event"])).toEqual(["msg450"]);
  await unmount();
});

test("an older hit, clicked before the first sync, moves the window to it", async () => {
  const unmount = await mountBeforeSync(100, 500);
  expect(labels()[0]).toBe("[m0000]");
  expect(labels().at(-1)).toBe("[m0200]");
  expect(messagesBox().scrollTop).toBe(ROW_Y - BOX_HEIGHT / 3);
  expect(marked().map((row) => row.attributes["data-event"])).toEqual(["msg100"]);
  expect(renderToString(<Probe />)).toBe("taken");
  await unmount();
});

test("the words are marked with a highlight where the browser has one", async () => {
  const ranges = fakeHighlights();
  const store = longChat(10);
  jumpTo({ ...jumpOf(4), words: ["PANGOLIN", "m0004"] });
  const unmount = await mount(store);
  expect((globalThis as any).CSS.highlights.get("search-hit").ranges).toHaveLength(2);
  expect(ranges.map((range) => range.node.data.slice(range.start, range.end)).sort()).toEqual(["m0004", "pangolin"]);
  await unmount();
});

// A pasted base64 blob searched for "a": every letter is a match.
test("a message with 100k matches is marked up to a cap, and the jump is taken", async () => {
  fakeHighlights();
  const store = longChat(10);
  store.apply({ type: "event", event: { ...event("t1", "msg.user", { text: "A".repeat(100_000), clientId: "blob" }), id: "blob" } });
  jumpTo({ thread: "t1", eventId: "blob", cursor: 0, words: ["a"] });
  const unmount = await mount(store);
  expect((globalThis as any).CSS.highlights.get("search-hit").ranges).toHaveLength(1000);
  expect(renderToString(<Probe />)).toBe("taken");
  await unmount();
});

test("a jump whose marking throws is still taken, so the chat opens again", async () => {
  fakeHighlights();
  (globalThis as any).Highlight = class {
    constructor() {
      throw new RangeError("Maximum call stack size exceeded");
    }
  };
  const store = longChat(10);
  jumpTo(jumpOf(4));
  // React reports the throw; what matters is that the jump isn't left waiting.
  const quiet = console.error;
  console.error = () => {};
  try {
    await mount(store).catch(() => undefined);
  } finally {
    console.error = quiet;
  }
  expect(renderToString(<Probe />)).toBe("taken");
});

test("wordsIn finds every word in every text node, any case", () => {
  const text = (data: string) => ({ nodeType: 3, textContent: data, childNodes: [] });
  const root = { nodeType: 1, childNodes: [text("Ferry to Lisbon"), { nodeType: 1, childNodes: [text("the lisbon ferry, the FERRY")] }] };
  const found = wordsIn(root as any, ["ferry", "Lisbon"]).map(([node, start, end]) => (node.textContent ?? "").slice(start, end));
  expect(found).toEqual(["Ferry", "Lisbon", "ferry", "FERRY", "lisbon"]);
});

// ---------- An imported record ----------

const imported = { source: "codex", id: "c1", batch: "b1", format: 1 };
const recordMessage = (i: number): StoredEvent => ({ ...event("r", "import.message", { i, role: "user", text: `record line ${i}` }), id: `rm${i}`, cursor: 1000 + i });
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, n) => recordMessage(from + n));

// What the composer that continues a record asks for, so it draws.
const estimate = { model: "claude-sonnet-4-6", provider: "anthropic", effort: "high", efforts: ["low", "high"], tokens: 1200, budget: 80000, fits: true, summarizeTokens: 1300, summarizeFits: true };

function fakeRecordDesk(pages: Record<string, object>) {
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    if (url.startsWith("/api/imports/records/r/continue")) return Response.json(estimate);
    if (url === "/api/models") return Response.json([{ id: "claude-sonnet-4-6", name: "Sonnet", contextWindow: 200000 }]);
    if (!url.startsWith("/api/imports/records/r/messages")) return Response.json({});
    const query = url.split("?")[1]!;
    urls.push(query);
    return Response.json(pages[query] ?? { messages: [], next: null });
  }) as typeof fetch;
  return urls;
}

function recordStore(messages = 2000): Store {
  const store = createStore();
  store.apply({ type: "event", event: created("r", "Imported chat", { kind: "imported", provider: "imported", model: "unknown", imported }) });
  store.apply({ type: "event", event: event("r", "import.complete", { messages, hash: "h" }) });
  store.apply({ type: "synced", cursor: store.get().cursor });
  return store;
}

// The pages here are short: React's development build compares every row's
// props on a re-render, which makes hundreds of rows slow in a test but not
// in the browser. test/http/search.test.ts checks the full-size pages.
test("a hit in a record loads the messages around it, marks it, and pages up from there", async () => {
  const hit = recordMessage(1200);
  const urls = fakeRecordDesk({
    [`before=${hit.cursor + 1}&limit=100`]: { messages: range(1196, 1201), previous: 1000 + 1196 },
    [`after=${hit.cursor}&limit=100`]: { messages: range(1201, 1206), next: 1000 + 1205 },
    [`before=${1000 + 1196}`]: { messages: range(1190, 1196), previous: 1000 + 1190 },
  });
  jumpTo({ thread: "r", eventId: hit.id, cursor: hit.cursor, words: ["line"] });
  const unmount = await mount(recordStore(), "r");
  expect(urls.sort()).toEqual([`after=${hit.cursor}&limit=100`, `before=${hit.cursor + 1}&limit=100`]);
  const text = dom.container.textContent as string;
  expect(text).toContain("record line 1196");
  expect(text).toContain("record line 1205");
  expect(text).not.toContain("record line 1195");
  expect(marked().map((row) => row.attributes["data-event"])).toEqual([hit.id]);
  const box = find(dom.container, (node) => String(node.attributes?.class).includes("record-messages"));
  expect(box.scrollTop).toBe(ROW_Y - BOX_HEIGHT / 3);

  await act(async () => reactProps(button("Show earlier messages")).onClick());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  expect(urls).toContain(`before=${1000 + 1196}`);
  const after = dom.container.textContent as string;
  expect(after.indexOf("record line 1190")).toBeGreaterThan(-1);
  expect(after.indexOf("record line 1190")).toBeLessThan(after.indexOf("record line 1196"));
  expect(button("Show more messages")).toBeDefined();
  await unmount();
});

test("a record opened without a hit still reads from its start, with nothing earlier to show", async () => {
  const urls = fakeRecordDesk({ "after=0": { messages: range(0, 2), next: null } });
  const unmount = await mount(recordStore(2), "r");
  expect(urls).toEqual(["after=0"]);
  expect(button("Show earlier messages")).toBeUndefined();
  await unmount();
});
