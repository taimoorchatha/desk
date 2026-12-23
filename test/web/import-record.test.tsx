// A record in its pane: the header line, its messages loaded by page and drawn
// as text, a call's card holding its result, its files, redactions, and the
// composer that continues it in a new chat, whole, recent or summarized.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import "../../src/web/packages/index.ts";
import { Chat } from "../../src/web/packages/chat-view/chat.tsx";
import { packageDefinition, putBack, unregister } from "../../src/web/slots.tsx";
import { refreshModels } from "../../src/web/models.ts";
import { createStore, OPEN_THREAD, StoreContext, type OpenThread, type Store } from "../../src/web/store.ts";
import { created, event, find, findAll, reactProps } from "./children-kit.tsx";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
beforeEach(() => {
  (globalThis as any).location = { hash: "" };
});
afterEach(() => {
  delete (globalThis as any).location;
  globalThis.fetch = realFetch;
});

const imported = { source: "codex", id: "c1", batch: "b1", createdAt: "2026-08-12T14:03:00Z", cwd: "/home/me/api", format: 1 };
const record = (extra: object = {}) => created("r", "Fix the flaky test", { kind: "imported", provider: "imported", model: "unknown", imported, ...extra });
const complete = (messages: number) => event("r", "import.complete", { messages, hash: "h" });
const message = (i: number, data: object) => ({ ...event("r", "import.message", { i, text: "", ...data }), id: `m${i}`, cursor: 100 + i });

const page = [
  message(0, { role: "user", text: "Why is <b>this</b> flaky? [see](https://evil.example)" }),
  message(1, { role: "assistant", text: "Let me run it.", thinking: "secret plan", model: "gpt-5.5-codex" }),
  message(2, { role: "call", name: "shell", call: "call_7", text: '{"command":["npm","test"]}' }),
  message(3, { role: "result", call: "call_7", status: "error", text: "1 failing" }),
  message(4, { role: "system", text: "<environment_context>" }),
];

type Call = { method: string; url: string; body?: any };
const estimate = { model: "claude-sonnet-4-6", provider: "anthropic", effort: "high", efforts: ["low", "high"], tokens: 1200, budget: 80000, fits: true, summarizeTokens: 1300, summarizeFits: true };

function fakeDesk(answers: { pages?: { messages: object[]; next: number | null }[]; estimate?: object; file?: Response; continued?: object } = {}) {
  const calls: Call[] = [];
  let read = 0;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.startsWith("/api/imports/records/r/messages")) return Response.json((answers.pages ?? [{ messages: page, next: null }])[read++]);
    if (url.startsWith("/api/imports/records/r/continue") && method === "GET") return Response.json(answers.estimate ?? estimate);
    if (url === "/api/imports/records/r/continue") return Response.json(answers.continued ?? { id: "new-chat" });
    if (url.startsWith("/api/imports/files/")) return answers.file ?? new Response("no", { status: 404 });
    if (url === "/api/models") return Response.json([{ id: "claude-sonnet-4-6", name: "Sonnet", contextWindow: 200000 }]);
    return Response.json({});
  }) as typeof fetch;
  return calls;
}

function storeWith(events: ReturnType<typeof event>[]): Store {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  store.apply({ type: "synced", cursor: store.get().cursor });
  return store;
}

async function open(store: Store) {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () =>
    root.render(
      <StoreContext.Provider value={store}>
        <Chat store={store} thread="r" />
      </StoreContext.Provider>,
    ),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  const button = (text: string) => find(dom.container, (node) => node.tagName === "button" && node.textContent.startsWith(text));
  const click = async (text: string) => {
    await act(async () => reactProps(button(text)).onClick({ preventDefault() {} }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  };
  const type = (text: string) => act(async () => reactProps(find(dom.container, (node) => node.tagName === "textarea")).onChange({ target: { value: text } }));
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { dom, text: () => dom.container.textContent as string, button, click, type, done };
}

test("a record opens as a record: the header line, then its messages, drawn as text", async () => {
  const calls = fakeDesk();
  const view = await open(storeWith([record(), complete(5)]));
  expect(view.text()).toContain("Imported from Codex · Aug 12, 2026 · 5 messages");
  // Naming the source never asks desk to scan the disk for sources.
  expect(calls.some((call) => call.url === "/api/imports/sources")).toBe(false);
  expect(view.text()).toContain("Why is <b>this</b> flaky? [see](https://evil.example)");
  expect(findAll(view.dom.container, (node) => node.tagName === "b")).toHaveLength(0);
  expect(findAll(view.dom.container, (node) => node.tagName === "a" && String(node.attributes.href).includes("evil"))).toHaveLength(0);
  expect(view.text()).not.toContain("secret plan");
  await view.click("Show thinking");
  expect(view.text()).toContain("secret plan");
  // The result shows once, inside its call's folded card.
  const card = find(view.dom.container, (node) => node.attributes?.class === "msg imported-call");
  expect(card.textContent).toContain("shell");
  expect(card.textContent).toContain('{"command":["npm","test"]}');
  expect(card.textContent).toContain("1 failing");
  expect(view.text().split("1 failing")).toHaveLength(2);
  expect(find(view.dom.container, (node) => node.attributes?.class === "msg imported-note").textContent).toContain("<environment_context>");
  await view.done();
});

test("messages load a page at a time, after the last cursor", async () => {
  const calls = fakeDesk({ pages: [{ messages: page.slice(0, 2), next: 101 }, { messages: page.slice(2), next: null }] });
  const view = await open(storeWith([record(), complete(5)]));
  expect(view.text()).not.toContain("1 failing");
  await view.click("Show more messages");
  expect(calls.filter((call) => call.url.includes("/messages")).map((call) => call.url)).toEqual(["/api/imports/records/r/messages?after=0", "/api/imports/records/r/messages?after=101"]);
  expect(view.text()).toContain("1 failing");
  expect(view.button("Show more messages")).toBeUndefined();
  await view.done();
});

test("a redaction blanks a loaded message", async () => {
  fakeDesk();
  const store = storeWith([record(), complete(5)]);
  const view = await open(store);
  await act(async () => store.apply({ type: "event", event: event("r", "event.redacted", { target: "m0", reason: "key" }) }));
  expect(view.text()).not.toContain("flaky?");
  await view.done();
});

test("a kept image shows inline from desk's route; another file is a download; one not kept says so", async () => {
  const files = [
    { name: "shot.png", mime: "image/png", bytes: 3, sha256: "a".repeat(64) },
    { name: "logo.svg", mime: "image/svg+xml", bytes: 2048, sha256: "b".repeat(64) },
    { name: "huge.mov", mime: "video/quicktime", bytes: 5e7 },
  ];
  const calls = fakeDesk({ pages: [{ messages: [message(0, { role: "user", text: "see", files })], next: null }], file: new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }) });
  const view = await open(storeWith([record(), complete(1)]));
  expect(calls.some((call) => call.url === `/api/imports/files/${"a".repeat(64)}?event=m0`)).toBe(true);
  const img = find(view.dom.container, (node) => node.tagName === "img");
  expect(img.attributes.src).toBe("data:image/png;base64,AQID");
  expect(view.button("logo.svg")).toBeDefined();
  expect(view.text()).toContain("huge.mov · 50.0 MB · not kept");
  await view.done();
});

test("a record that fits continues whole, in place: Send puts its chat in this tab (#127)", async () => {
  const calls = fakeDesk();
  const opened: OpenThread[] = [];
  const onOpen = (e: Event) => opened.push((e as CustomEvent<OpenThread>).detail);
  globalThis.addEventListener(OPEN_THREAD, onOpen);
  const view = await open(storeWith([record(), complete(5)]));
  expect(view.text()).toContain("Enter continues this chat here");
  await view.type("What did we decide?");
  await view.click("Send");
  globalThis.removeEventListener(OPEN_THREAD, onOpen);
  const sent = calls.find((call) => call.method === "POST")!;
  expect(sent.url).toBe("/api/imports/records/r/continue");
  expect(sent.body).toMatchObject({ how: "whole", text: "What did we decide?", model: "claude-sonnet-4-6", provider: "anthropic", inPlace: true });
  expect(typeof sent.body.clientId).toBe("string");
  expect(sent.body.workspace).toBeUndefined();
  expect(opened).toEqual([{ from: "r", thread: "new-chat", beside: false }]);
  expect(location.hash).toBe("");
  await view.done();
});

test("when another tab continued the record first, Send posts the message to that chat", async () => {
  const calls = fakeDesk({ continued: { id: "theirs", existing: true } });
  const view = await open(storeWith([record(), complete(5)]));
  await view.type("And then?");
  await view.click("Send");
  const posts = calls.filter((call) => call.method === "POST");
  expect(posts.map((call) => call.url)).toEqual(["/api/imports/records/r/continue", "/api/threads/theirs/messages"]);
  expect(posts[1]!.body).toEqual({ text: "And then?", clientId: posts[0]!.body.clientId });
  await view.done();
});

test("Continue from here on the owner's message carries the record up to it, with its words to rewrite", async () => {
  const calls = fakeDesk();
  const view = await open(storeWith([record(), complete(5)]));
  await view.click("Continue from here");
  const box = () => find(view.dom.container, (node) => node.tagName === "textarea");
  expect(reactProps(box()).value).toBe("Why is <b>this</b> flaky? [see](https://evil.example)");
  expect(calls.some((call) => call.method === "GET" && call.url === "/api/imports/records/r/continue?at=m0")).toBe(true);
  expect(view.text()).toContain("The new chat carries this chat up to the message you picked.");
  await view.type("Why is this test flaky on CI?");
  await view.click("Send");
  const sent = calls.find((call) => call.method === "POST")!;
  expect(sent.body).toMatchObject({ how: "whole", text: "Why is this test flaky on CI?", at: "m0" });
  // A cut is a chat of its own, never the record's.
  expect(sent.body.inPlace).toBeUndefined();
  // Sent, the box carries the whole record again.
  expect(view.text()).not.toContain("up to the message you picked");
  await view.done();
});

test("Continue from here on a reply starts empty, and Carry all of it goes back to the whole record", async () => {
  const calls = fakeDesk({ pages: [{ messages: page.slice(1, 2), next: null }] });
  const view = await open(storeWith([record(), complete(5)]));
  await view.click("Continue from here");
  expect(reactProps(find(view.dom.container, (node) => node.tagName === "textarea")).value).toBe("");
  expect(calls.some((call) => call.url === "/api/imports/records/r/continue?at=m1")).toBe(true);
  await view.click("Carry all of it");
  await view.type("go on");
  await view.click("Send");
  expect(calls.find((call) => call.method === "POST")!.body.at).toBeUndefined();
  await view.done();
});

test("the edit box picks the new chat's effort, starting at the model's default", async () => {
  const calls = fakeDesk();
  const view = await open(storeWith([record(), complete(5)]));
  const select = () => find(view.dom.container, (node) => node.tagName === "select" && node.attributes["aria-label"] === "Effort");
  expect(reactProps(select()).value).toBe("high");
  await act(async () => reactProps(select()).onChange({ target: { value: "low" } }));
  await view.type("go on");
  await view.click("Send");
  expect(calls.find((call) => call.method === "POST")!.body).toMatchObject({ effort: "low" });
  await view.done();
});

test("a long record shows two buttons: the recent part takes a message, summarize takes none", async () => {
  const calls = fakeDesk({ estimate: { ...estimate, tokens: 200000, fits: false, summarizeTokens: 184000 } });
  const view = await open(storeWith([record(), complete(5)]));
  expect(find(view.dom.container, (node) => node.tagName === "textarea")).toBeUndefined();
  expect(view.text()).toContain("Summarize, then continue · about 184,000 tokens");
  await view.click("Summarize, then continue");
  expect(calls.find((call) => call.method === "POST")?.body).toMatchObject({ how: "summarize" });
  expect(calls.find((call) => call.method === "POST")?.body.inPlace).toBeUndefined();
  expect(calls.find((call) => call.method === "POST")?.body.text).toBeUndefined();
  await view.click("Continue with the recent part");
  await view.type("Carry on");
  await view.click("Send");
  expect(calls.filter((call) => call.method === "POST").at(-1)?.body).toMatchObject({ how: "recent", text: "Carry on" });
  await view.done();
});

test("Continue from here on the owner's message, then Summarize, leaves its words for the summary chat's box", async () => {
  const calls = fakeDesk({ estimate: { ...estimate, tokens: 200000, fits: false } });
  const stored = new Map<string, string>();
  (globalThis as any).sessionStorage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v), removeItem: (k: string) => stored.delete(k) };
  try {
    const view = await open(storeWith([record(), complete(5)]));
    await view.click("Continue from here");
    await view.click("Summarize, then continue");
    expect(calls.find((call) => call.method === "POST")!.body).toMatchObject({ how: "summarize", at: "m0" });
    expect(stored.get("desk.summary-draft.new-chat")).toBe("Why is <b>this</b> flaky? [see](https://evil.example)");
    await view.done();
  } finally {
    delete (globalThis as any).sessionStorage;
  }
});

test("Find memories shows what it carries, sends no text, and keeps the owner's draft", async () => {
  const calls = fakeDesk({ estimate: { ...estimate, tokens: 200000, fits: false, budget: 80000 } });
  const view = await open(storeWith([record(), complete(5)]));
  expect(view.text()).toContain("Find memories · about 80,000 tokens");
  await view.click("Find memories");
  const sent = calls.find((call) => call.method === "POST")!;
  expect(sent.body).toMatchObject({ how: "memories", model: "claude-sonnet-4-6", provider: "anthropic" });
  expect(sent.body.text).toBeUndefined();
  expect(location.hash).toBe("#t-new-chat");
  await view.done();

  fakeDesk();
  const fits = await open(storeWith([record(), complete(5)]));
  await fits.type("half a thought");
  expect(fits.text()).toContain("Find memories · about 1,200 tokens");
  await fits.click("Find memories");
  expect(reactProps(find(fits.dom.container, (node) => node.tagName === "textarea")).value).toBe("half a thought");
  await fits.done();
});

// The record's cwd (/home/me/api) is text from the imported file; the page
// shows and sends only the real path desk checked, whole.
test("Work in the record's folder shows and sends the folder desk resolved", async () => {
  const calls = fakeDesk({ estimate: { ...estimate, recordFolder: { folder: "/Users/me/code/api" } } });
  const view = await open(storeWith([record(), complete(5)]));
  const label = find(view.dom.container, (node) => node.attributes?.class === "record-folder");
  expect(label.textContent).toBe(" Work in /Users/me/code/api");
  expect(label.attributes.title).toBeUndefined();
  const box = find(view.dom.container, (node) => node.tagName === "input" && reactProps(node).type === "checkbox");
  await act(async () => reactProps(box).onChange({ target: { checked: true } }));
  await view.type("go");
  await view.click("Send");
  expect(calls.find((call) => call.method === "POST")?.body.workspace).toBe("/Users/me/code/api");
  await view.done();
});

test("a record's folder desk refuses is not offered, and the page says why", async () => {
  const problem = "/Users/me/Library/LaunchAgents holds settings or programs that run outside desk's sandbox";
  const calls = fakeDesk({ estimate: { ...estimate, recordFolder: { problem } } });
  const view = await open(storeWith([record(), complete(5)]));
  expect(find(view.dom.container, (node) => node.tagName === "input" && reactProps(node).type === "checkbox")).toBeUndefined();
  expect(view.text()).toContain(`The new chat works in your default folder: ${problem}`);
  await view.type("go");
  await view.click("Send");
  expect(calls.find((call) => call.method === "POST")?.body.workspace).toBeUndefined();
  await view.done();
});

test("an undone record has no composer and says how to restore it", async () => {
  fakeDesk();
  const view = await open(storeWith([record(), complete(5), event("r", "import.hidden", { batch: "b1", hidden: true })]));
  expect(view.text()).toContain("This chat's import was undone.");
  expect(find(view.dom.container, (node) => node.tagName === "textarea")).toBeUndefined();
  await view.done();
});

test("with the import package off, a record says so instead of drawing as a chat", async () => {
  fakeDesk();
  const pkg = packageDefinition("import")!;
  unregister("import");
  try {
    const view = await open(storeWith([record(), complete(5)]));
    expect(view.text()).toContain("This chat was imported. Turn the import package on in Settings to read it.");
    expect(find(view.dom.container, (node) => node.tagName === "textarea")).toBeUndefined();
    await view.done();
  } finally {
    putBack(pkg);
  }
});

test("a call, its result and a system note each offer Redact, as desk's own tool steps do", async () => {
  fakeDesk();
  const view = await open(storeWith([record(), complete(5)]));
  const redactIn = (node: any) => findAll(node, (each) => each.tagName === "button" && each.textContent === "Redact");
  const card = find(view.dom.container, (node) => node.attributes?.class === "msg imported-call");
  const parts = findAll(card, (node) => String(node.attributes?.class ?? "").startsWith("imported-part"));
  expect(parts).toHaveLength(2);
  expect(parts[0].textContent).toContain('{"command":["npm","test"]}');
  expect(redactIn(parts[0])).toHaveLength(1);
  expect(parts[1].textContent).toContain("1 failing");
  expect(redactIn(parts[1])).toHaveLength(1);
  const note = find(view.dom.container, (node) => node.tagName === "details" && String(node.attributes?.class).includes("imported-note"));
  expect(redactIn(note.parentNode)).toHaveLength(1);
  // The owner's message, the assistant's, the call, its result and the note.
  expect(redactIn(view.dom.container)).toHaveLength(5);
  await view.done();
});

test("when desk refuses its default model, the picker stays so another can be picked", async () => {
  const calls = fakeDesk();
  const answer = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url === "/api/imports/records/r/continue") return new Response("This chat's folder is gone. Pick a model.", { status: 409 });
    return answer(url, init);
  }) as typeof fetch;
  // The page's model list is shared, so another test file may have read it first.
  await refreshModels();
  const view = await open(storeWith([record(), complete(5)]));
  expect(view.text()).toContain("Pick a model.");
  const picker = find(view.dom.container, (node) => node.tagName === "button" && node.attributes?.class === "mp-button");
  expect(picker).toBeDefined();
  // What opening the picker's list needs from a browser.
  Object.assign(globalThis, { innerWidth: 1000, innerHeight: 800, localStorage: { getItem: () => null, setItem() {} } });
  Object.getPrototypeOf(picker).getBoundingClientRect = () => ({ top: 700, bottom: 720, left: 100, right: 180 });
  try {
    await act(async () => reactProps(picker).onClick({}));
    const row = find(view.dom.container, (node) => node.attributes?.role === "option" && node.textContent.includes("Sonnet"));
    await act(async () => reactProps(row).onClick({}));
  } finally {
    delete Object.getPrototypeOf(picker).getBoundingClientRect;
    for (const name of ["innerWidth", "innerHeight", "localStorage"]) delete (globalThis as any)[name];
  }
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  expect(calls.some((call) => call.url === "/api/imports/records/r/continue?model=claude-sonnet-4-6&provider=anthropic")).toBe(true);
  expect(find(view.dom.container, (node) => node.tagName === "textarea")).toBeDefined();
  await view.done();
});

// Every /messages read waits until the test answers it; the rest is fakeDesk's.
function slowPages() {
  const calls = fakeDesk();
  const answer = globalThis.fetch;
  const waiting: ((page: object) => void)[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (!url.startsWith("/api/imports/records/r/messages")) return answer(url, init);
    calls.push({ method: "GET", url });
    return Response.json(await new Promise((resolve) => waiting.push(resolve)));
  }) as typeof fetch;
  const reads = () => calls.filter((call) => call.url.includes("/messages")).map((call) => call.url.split("?")[1]);
  return { waiting, reads };
}

test("a record that grows while its first page loads still loads what was added", async () => {
  const desk = slowPages();
  const store = storeWith([record(), complete(2)]);
  const view = await open(store);
  // A re-import adds two messages; its import.complete lands before the first page, read before the append.
  await act(async () => store.apply({ type: "event", event: complete(4) }));
  await act(async () => desk.waiting[0]!(({ messages: page.slice(0, 2), next: null })));
  expect(desk.reads()).toEqual(["after=0", "after=101"]);
  await act(async () => desk.waiting[1]!({ messages: page.slice(2, 4), next: null }));
  expect(view.text()).toContain("1 failing");
  expect(desk.reads()).toHaveLength(2);
  await view.done();
});

test("a scroll that lands before React draws a page doesn't load that page again", async () => {
  const desk = slowPages();
  const view = await open(storeWith([record(), complete(5)]));
  await act(async () => desk.waiting[0]!({ messages: page.slice(0, 2), next: 101 }));
  const scroller = find(view.dom.container, (node) => String(node.attributes?.class ?? "").includes("record-messages"));
  const nearBottom = { currentTarget: { scrollHeight: 1000, scrollTop: 700, clientHeight: 200 } };
  // The handler React holds until its next commit, which still says next = 101.
  const onScroll = reactProps(scroller).onScroll;
  await act(async () => onScroll(nearBottom));
  await act(async () => {
    desk.waiting[1]!({ messages: page.slice(2), next: null });
    // The load finishes before React renders it, and a scroll lands in that gap.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    onScroll(nearBottom);
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  expect(desk.reads()).toEqual(["after=0", "after=101"]);
  expect(view.text().split("1 failing")).toHaveLength(2);
  await view.done();
});
