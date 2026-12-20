// Continue in a new chat with a summary (docs/spec/compaction.md, decision 11):
// the panel's prefill, the chat header's two lines and the note's row.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { builtinPackages } from "../../src/web/packages/index.ts";
import { ContinueHeader, continuedNoteRenderer, openContinue } from "../../src/web/packages/compaction/continue.tsx";
import { MeterMenu } from "../../src/web/packages/compaction/menu.tsx";
import { refreshModels } from "../../src/web/models.ts";
import { StoreContext, type Store } from "../../src/web/store.ts";
import { answerWith, click, created, event, fakeFetch, mount, propsOf, realFetchBack, requests, storeWith, threeExchanges } from "./compaction-kit.tsx";
import { emptyModelLists } from "./models-kit.ts";

const models = [
  { id: "claude-sonnet-5-5", name: "Sonnet", provider: "anthropic", contextWindow: 200_000, efforts: [] },
  { id: "gpt-6", name: "GPT", provider: "openai", contextWindow: 400_000, efforts: [] },
];

beforeAll(async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json(models)) as any;
  await refreshModels();
  globalThis.fetch = realFetch;
  (globalThis as any).location = { hash: "" };
});
afterAll(async () => {
  delete (globalThis as any).location;
  await emptyModelLists();
});
beforeEach(fakeFetch);
afterEach(realFetchBack);

// The old chat "T" is t1, in /work; its continuation is t2.
function chats(): Store {
  const events = threeExchanges();
  const store = storeWith(events);
  store.apply({ type: "event", event: event("thread.workspace_changed", { workspace: "/work", previous: "/old", by: "owner" }) });
  return store;
}
const header = (store: Store, thread: string) => renderToStaticMarkup(<StoreContext.Provider value={store}><ContinueHeader thread={thread} /></StoreContext.Provider>);
const inputs = (page: any) => {
  const found: any[] = [];
  const walk = (node: any) => {
    if (node.tagName === "input") found.push(node);
    node.childNodes?.forEach(walk);
  };
  walk(page);
  return found;
};
const type = (node: any, value: string) => act(async () => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!].onChange({ target: { value } }));

test("the package adds the header and the note's row", () => {
  const pkg = builtinPackages.find((each) => each.id === "compaction")!;
  expect((pkg.slots!["chat.header"] as any[]).map((each) => each.render)).toContain(ContinueHeader);
  expect(pkg.slots!["message.renderer"] as any[]).toContain(continuedNoteRenderer);
});

test("the old chat says where it was continued, and the new one what it continues", () => {
  const store = chats();
  expect(header(store, "t1")).toBe("");
  store.apply({ type: "event", event: event("thread.created", { title: "Round two", model: "gpt-6", effort: "high", system: "s", continuesChat: { thread: "t1", summary: "s1" } }, "c1", "t2") });
  store.apply({ type: "event", event: event("context.summarised", { through: "q3", model: "claude-sonnet-5-5", content: [], stopReason: "end_turn", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, continuedIn: "t2" }, "s1") });

  expect(header(store, "t1")).toContain('Continued in <a href="#t-t2">Round two</a>');
  expect(header(store, "t2")).toContain('Continues <a href="#t-t1">T</a>');
});

test("the panel opens prefilled, estimates the summary, and Start posts the picks and opens the new chat", async () => {
  const store = chats();
  answerWith((request) => (request.url === "/api/threads/t1/continue" ? Response.json({ id: "t2", summary: "s1" }) : undefined));
  const { page, done } = await mount(store, <ContinueHeader thread="t1" />);
  expect(page.textContent).not.toContain("Continue in a new chat");
  await act(async () => openContinue("t1"));

  const [title, folder] = inputs(page);
  expect(title.value).toBe("T (continued)");
  expect(folder.value).toBe("/work");
  expect(page.textContent).toContain("Summarise ≈60k tokens");
  await type(title, "Round two");
  await click(page, "Start");

  const posted = requests.find((request) => request.url === "/api/threads/t1/continue")!;
  expect(posted.body).toMatchObject({ model: "claude-sonnet-5-5", workspace: "/work", title: "Round two" });
  expect(posted.body.provider).toBeUndefined();
  expect((globalThis as any).location.hash).toBe("#t-t2");
  expect(page.textContent).not.toContain("Summarise");
  await done();
});

test("a refusal shows desk's words and keeps the panel open", async () => {
  const store = chats();
  answerWith(() => new Response("This chat is replying. Continue it when the reply ends.", { status: 409 }));
  const { page, done } = await mount(store, <ContinueHeader thread="t1" />);
  await act(async () => openContinue("t1"));
  await click(page, "Start");
  expect(page.textContent).toContain("This chat is replying. Continue it when the reply ends.");
  await click(page, "Cancel");
  expect(page.textContent).not.toContain("Start");
  await done();
});

test("the meter's menu opens the panel", async () => {
  const store = chats();
  const { page, done } = await mount(store, <><MeterMenu thread="t1" hover="h">m</MeterMenu><ContinueHeader thread="t1" /></>);
  await click(page, "m");
  await click(page, "Continue in a new chat with a summary");
  expect(page.textContent).toContain("Summarise ≈60k tokens");
  await click(page, "Cancel");
  await done();
});

test("the new chat's note is one collapsed row, as plain text", () => {
  const store = storeWith([created()]);
  const first = event("thread.created", { title: "N", model: "m", effort: "high", system: "s", continuesChat: { thread: "t1", summary: "s1" } }, "c1", "t2");
  const note = event("msg.system", { text: "[desk] <b>summary</b>" }, "n1", "t2");
  const later = event("msg.system", { text: "a later note" }, "n2", "t2");
  const Row = continuedNoteRenderer.render;
  const html = (each: typeof note) => renderToStaticMarkup(<StoreContext.Provider value={store}><Row event={each} events={[first, note, later]} store={store} /></StoreContext.Provider>);

  expect(html(note)).toContain("<summary>Summary of T</summary>");
  expect(html(note)).toContain("&lt;b&gt;summary&lt;/b&gt;");
  expect(html(later)).toBe("");
  const plain = event("thread.created", { title: "P", model: "m", effort: "high", system: "s" }, "c3", "t3");
  expect(renderToStaticMarkup(<Row event={{ ...note, thread: "t3" }} events={[plain]} store={store} />)).toBe("");
});

test("the note row and the old chat's \"Continued in\" line each offer Redact", () => {
  const store = chats();
  const first = event("thread.created", { title: "N", model: "m", effort: "high", system: "s", continuesChat: { thread: "t1", summary: "s1" } }, "c1", "t2");
  const note = event("msg.system", { text: "[desk] header\n\n[summary]\n  The key is sk-live-SECRET." }, "n1", "t2");
  const Row = continuedNoteRenderer.render;
  const row = renderToStaticMarkup(<StoreContext.Provider value={store}><Row event={note} events={[first, note]} store={store} /></StoreContext.Provider>);
  expect(row).toContain("<button>Redact</button>");

  store.apply({ type: "event", event: event("context.summarised", { through: "q3", model: "claude-sonnet-5-5", content: [], stopReason: "end_turn", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, continuedIn: "t2" }, "s1") });
  expect(header(store, "t1")).toContain("<button>Redact</button>");
  expect(header(store, "t2")).not.toContain("Redact");
});
