// The timeline's side of compaction: the divider and its actions, the
// "Condensed up to here" line, the failed row, and the row under a reply
// that failed for being over the window (docs/spec/compaction.md, 9 and 12).
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { builtinNotes } from "../../src/awareness/notes.ts";
import type { StoredEvent } from "../../src/types.ts";
import "../../src/web/packages/index.ts";
import { Chat } from "../../src/web/packages/chat-view/chat.tsx";
import { refreshModels } from "../../src/web/models.ts";
import { Slot } from "../../src/web/slots.tsx";
import { StoreContext } from "../../src/web/store.ts";
import { answer, answerWith, ask, button, click, event, fakeFetch, mount, propsOf, realFetchBack, requests, storeWith, threeExchanges } from "./compaction-kit.tsx";
import { emptyModelLists } from "./models-kit.ts";

beforeEach(fakeFetch);
afterEach(realFetchBack);
afterAll(emptyModelLists);

const usage = { input: 60_000, output: 2_000, cacheRead: 0, cacheWrite: 0 };
function compacted(extra: Record<string, unknown> = {}, id = "c1"): StoredEvent {
  const content = [{ type: "text", text: "<summary>Did <script>alert(1)</script> things</summary>", citations: null }];
  return event("context.compacted", { how: "desk", by: "owner", through: "q3", model: "claude-sonnet-5-5", content, stopReason: "end_turn", usage, tokens: { before: 65_000, after: 6_000 }, ...extra }, id);
}

function rows(events: StoredEvent[]): string {
  const store = storeWith(events);
  const view = store.viewOf("t1");
  const html = view.map((each) => renderToStaticMarkup(<StoreContext.Provider value={store}><Slot name="message.renderer" keyedBy={each.type} props={{ event: each, events: view, store }} /></StoreContext.Provider>));
  return html.join("\n");
}

test("the divider gives the sizes, the model and the cost, and opens to the summary as plain text", () => {
  const html = rows([...threeExchanges(), compacted({ instructions: "keep file names" })]);
  expect(html).toContain("Compacted · 65k → ≈6k tokens · claude-sonnet-5-5 · $0.14");
  expect(html).toContain("Did &lt;script&gt;alert(1)&lt;/script&gt; things");
  expect(html).not.toContain("<script>");
  expect(html).toContain("Focus: keep file names");
  expect(html).toContain("The reply above and everything after it are kept word for word.");
  expect(html).toContain("Undo compaction");
  expect(html).toContain("Branch from before");
});

test("an automatic one says auto, and a prepared one says it was written in the background", () => {
  const html = rows([...threeExchanges(), compacted({ by: "auto", prepared: "p1" })]);
  expect(html).toContain("· auto ·");
  expect(html).toContain("Prepared in the background.");
});

test("/compact N% names its share and turns, and marks where the kept part begins", async () => {
  const events = [...threeExchanges(), compacted({ through: "q2", percent: 40 })];
  expect(rows(events)).toContain("Compacted the oldest 40% · 2 turns · ");
  const store = storeWith(events);
  const { page, done } = await mount(store, <Chat store={store} thread="t1" autoFocus={false} />);
  try {
    const text: string = page.textContent;
    expect(propsOf(page, button("Condensed up to here"))).toBeDefined();
    expect(text.indexOf("two")).toBeLessThan(text.indexOf("Condensed up to here"));
    expect(text.indexOf("Condensed up to here")).toBeLessThan(text.indexOf("three"));
  } finally {
    await done();
  }
});

test("turns count from the compaction in force when it was stored, never an undone one", () => {
  const chat = threeExchanges();
  const whole = compacted({}, "cA");
  const undone = event("context.compaction_undone", { compaction: "cA" });
  const html = rows([...chat, whole, undone, compacted({ through: "q1", percent: 40 }, "cB")]);
  expect(html).toContain("Compacted the oldest 40% · 1 turn · ");

  const next = threeExchanges();
  const first = compacted({ through: "q1", percent: 20 }, "cA");
  expect(rows([...next, first, compacted({ through: "q3", percent: 70 }, "cB")])).toContain("Compacted the oldest 70% · 2 turns · ");
});

// One owner's message answered through three tool calls, then one more exchange.
function toolLoop(): StoredEvent[] {
  const events = [...threeExchanges().slice(0, 1), ask("read the files", "q1"), event("execution.started", { executionId: "x1" })];
  let parent = "q1";
  for (const n of [1, 2, 3]) {
    const call = { type: "tool_use", id: `call${n}`, name: "read", input: { path: `f${n}` } };
    const reply = answer(`r${n}`, parent, 10_000 * n);
    events.push({ ...reply, data: { ...(reply.data as object), content: [call] } });
    events.push(event("tool.started", { executionId: "x1", callId: `call${n}`, name: "read", input: { path: `f${n}` }, title: `read f${n}`, kind: "read" }));
    events.push(event("tool.ended", { executionId: "x1", callId: `call${n}`, status: "completed", output: "x".repeat(35_000), ms: 1 }, `t${n}`));
    parent = `t${n}`;
  }
  return [...events, answer("r4", parent, 40_000, "read them"), event("execution.ended", { executionId: "x1", outcome: "done" }), ask("now summarise", "q2"), answer("r5", "q2", 50_000, "done")];
}

test("a cut at a tool's result is marked under the folded steps, naming the step", () => {
  const events = toolLoop();
  const store = storeWith([...events, compacted({ through: "t1", percent: 50 })]);
  const html = renderToStaticMarkup(<StoreContext.Provider value={store}><Chat store={store} thread="t1" autoFocus={false} /></StoreContext.Provider>);
  expect(html.split("condensed-mark").length - 1).toBe(1);
  expect(html).toContain("Condensed up to here: through “read f1”, in the steps above");
  expect(html.indexOf("Ran 3 steps")).toBeLessThan(html.indexOf("Condensed up to here"));
});

test("unfolding the steps doesn't mark a tool's result twice", async () => {
  const store = storeWith([...toolLoop(), compacted({ through: "t1", percent: 50 })]);
  const { page, done } = await mount(store, <Chat store={store} thread="t1" autoFocus={false} />);
  try {
    await act(async () => propsOf(page, (node) => node.tagName === "button" && node.attributes?.class === "fold").onClick());
    expect(page.textContent).toContain("read f3");
    let marks = 0;
    const walk = (node: any) => {
      if (node.attributes?.class === "notice condensed-mark") marks++;
      node.childNodes?.forEach(walk);
    };
    walk(page);
    expect(marks).toBe(1);
  } finally {
    await done();
  }
});

test("undone, it says so and offers no Undo", () => {
  const undone = event("context.compaction_undone", { compaction: "c1" });
  const html = rows([...threeExchanges(), compacted({ through: "q2", percent: 40 }), undone]);
  expect(html).toContain("Compacted the oldest 40%, then undone · ");
  expect(html).not.toContain("Undo compaction");
  expect(html).toContain("Undone: the chat sends what it would have without this summary.");
});

test("redacted, the summary is gone and the divider says the chat sends its full history", () => {
  const redacted = event("event.redacted", { target: "c1", reason: "" });
  const html = rows([...threeExchanges(), compacted(), redacted]);
  expect(html).toContain("The summary was redacted. The chat sends its full history until you compact again.");
  expect(html).not.toContain("Undo compaction");
});

test("Undo posts the compaction's id; Branch from before forks after the reply to the cut", async () => {
  const store = storeWith([...threeExchanges(), compacted({ through: "q2", percent: 40 })]);
  answerWith((request) => (request.url.endsWith("/branch") ? Response.json({ thread: "t9" }) : undefined));
  const { page, done } = await mount(store, <Chat store={store} thread="t1" autoFocus={false} />);
  await click(page, "Undo compaction");
  expect(requests.at(-1)).toMatchObject({ url: "/api/threads/t1/compact/undo", method: "POST", body: { compaction: "c1" } });
  await click(page, "Branch from before");
  expect(requests.at(-1)).toMatchObject({ url: "/api/threads/t1/branch", body: { at: "a2", how: "after" } });
  await done();
});

test("a refused Undo shows desk's words", async () => {
  const store = storeWith([...threeExchanges(), compacted()]);
  answerWith(() => new Response("This chat is replying. Undo when the reply ends.", { status: 409 }));
  const { page, done } = await mount(store, <Chat store={store} thread="t1" autoFocus={false} />);
  await click(page, "Undo compaction");
  expect(page.textContent).toContain("This chat is replying. Undo when the reply ends.");
  await done();
});

test("a failed compaction is a muted row with its reason and Try again", async () => {
  const failed = event("context.compaction_failed", { by: "owner", model: "m", reason: "the model wrote no summary" });
  const store = storeWith([...threeExchanges(), failed]);
  const { page, done } = await mount(store, <Chat store={store} thread="t1" autoFocus={false} />);
  expect(page.textContent).toContain("Couldn't compact: the model wrote no summary · Try again");
  await click(page, "Try again");
  expect(requests.at(-1)).toMatchObject({ url: "/api/threads/t1/compact", method: "POST" });
  await done();
});

async function windowOf(contextWindow: number) {
  answerWith((request) => (request.url === "/api/models" ? Response.json([{ id: "claude-sonnet-5-5", name: "Sonnet 5.5", contextWindow, efforts: [] }]) : undefined));
  await refreshModels();
  answerWith(() => undefined);
}

const failedOver = (error: string, id = "x9") => event("execution.ended", { executionId: id, outcome: "failed", error });

test("a reply over the window gets a row in plain words, with Compact now when the rest would fit", async () => {
  await windowOf(60_000);
  const store = storeWith([...threeExchanges(), ask("more", "q4"), failedOver("prompt is too long: 212000 tokens > 200000 maximum")]);
  const { page, done } = await mount(store, <Chat store={store} thread="t1" autoFocus={false} />);
  expect(page.textContent).toContain("This chat is over Sonnet 5.5's context window (≈65k of 60k tokens).");
  await click(page, "Compact now");
  expect(requests.at(-1)).toMatchObject({ url: "/api/threads/t1/compact", method: "POST" });
  expect(Object.keys(requests.at(-1)!.body)).toEqual(["clientId"]);
  await done();
});

test("after an Undo, the row gives desk's size, not one from replies sized under the undone summary", async () => {
  await windowOf(60_000);
  const chat = threeExchanges();
  const compaction = compacted({}, "cA");
  const underIt = [ask("four", "q4"), answer("a4", "q4", 8_000), ask("five", "q5"), answer("a5", "q5", 9_000)];
  const undone = event("context.compaction_undone", { compaction: "cA" });
  const html = rows([...chat, compaction, ...underIt, undone, ask("more", "q6"), failedOver("prompt is too long")]);
  expect(html).toContain("This chat is over Sonnet 5.5&#x27;s context window (≈65k of 60k tokens).");
  expect(html).toContain("Compact now");
});

test("a message too large on its own is named, and Compact now isn't offered", async () => {
  await windowOf(60_000);
  const html = rows([...threeExchanges(), ask("x".repeat(350_000), "q4"), failedOver("model_context_window_exceeded")]);
  expect(html).toContain("Your last message alone is ≈100k tokens, over Sonnet 5.5&#x27;s window.");
  expect(html).not.toContain("Compact now");
});

test("no row for another failure, an older overflow, or an unknown window", async () => {
  await windowOf(60_000);
  expect(rows([...threeExchanges(), failedOver("overloaded")])).not.toContain("context window");
  const older = rows([...threeExchanges(), failedOver("context_length_exceeded", "x1"), event("execution.ended", { executionId: "x2", outcome: "done" })]);
  expect(older).not.toContain("context window");
  await windowOf(0);
  expect(rows([...threeExchanges(), failedOver("prompt is too long")])).not.toContain("context window");
});

test("new chats learn about /compact, and the note goes with the package", () => {
  const note = builtinNotes.find((each) => each.package === "compaction")!;
  expect(note.topic).toBe("long chats");
  expect(note.line).toContain("/compact");
  expect(note.help).toContain("Undo compaction");
});

test("the Copy and Undo actions sit behind hover like a message's", async () => {
  const store = storeWith([...threeExchanges(), compacted()]);
  const { page, done } = await mount(store, <Chat store={store} thread="t1" autoFocus={false} />);
  expect(propsOf(page, button("Copy"))).toBeDefined();
  expect(propsOf(page, (node) => node.attributes?.class?.includes("compaction-divider") && node.attributes.class.includes("with-actions"))).toBeDefined();
  await done();
});
