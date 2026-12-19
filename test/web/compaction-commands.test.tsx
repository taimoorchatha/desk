// /compact [N%] [focus]: its parsing, the hint line while it is typed, and
// what it asks desk (docs/spec/compaction.md, decision 15).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "../../src/web/packages/index.ts";
import { Composer } from "../../src/web/packages/chat-view/composer.tsx";
import { StoreContext, type Store } from "../../src/web/store.ts";
import { type Cut, percentCut, wholeCut } from "../../src/compaction/cut.ts";
import type { StoredEvent } from "../../src/types.ts";
import { compactCommand, compactHint, parseCompact, type Plan, planCompact } from "../../src/web/packages/compaction/commands.ts";
import { answer, answerWith, ask, event, fakeFetch, mount, propsOf, realFetchBack, requests, storeWith, threeExchanges } from "./compaction-kit.tsx";

beforeEach(fakeFetch);
afterEach(realFetchBack);

test("a share is the first word, from 10% to 90%; the rest is the focus", () => {
  expect(parseCompact("")).toEqual({ focus: "" });
  expect(parseCompact("  keep every file path ")).toEqual({ focus: "keep every file path" });
  expect(parseCompact("40%")).toEqual({ percent: 40, focus: "" });
  expect(parseCompact("40% keep  file names")).toEqual({ percent: 40, focus: "keep  file names" });
  expect(parseCompact("10%")).toEqual({ percent: 10, focus: "" });
  expect(parseCompact("90%")).toEqual({ percent: 90, focus: "" });
});

test("punctuation after a share separates it from the focus, and never turns it into the whole cut", () => {
  expect(parseCompact("40%, keep file paths")).toEqual({ percent: 40, focus: "keep file paths" });
  expect(parseCompact("40%.")).toEqual({ percent: 40, focus: "" });
  expect(parseCompact("40%: keep paths")).toEqual({ percent: 40, focus: "keep paths" });
  expect(parseCompact("40%;keep paths")).toEqual({ percent: 40, focus: "keep paths" });
  expect(parseCompact("(40%) keep paths")).toEqual({ percent: 40, focus: "keep paths" });
  for (const args of ["40%keep paths", "40%% keep", "(40% keep", "40.%"]) {
    expect(parseCompact(args)).toEqual({ problem: "Pick a share from 10% to 90%, or /compact alone to condense everything but the last reply." });
  }
});

test("a share out of range, or not whole, says how to pick one", () => {
  for (const args of ["5%", "95%", "40.5%", "0%"]) {
    expect(parseCompact(args)).toEqual({ problem: "Pick a share from 10% to 90%, or /compact alone to condense everything but the last reply." });
  }
});

test("a bare number asks for the %, so a focus that starts with a number is never misread", () => {
  expect(parseCompact("40")).toEqual({ problem: "Add % to condense a share: /compact 40%." });
  expect(parseCompact("3 files matter")).toEqual({ problem: "Add % to condense a share: /compact 3%." });
  expect(parseCompact("3rd file matters")).toEqual({ focus: "3rd file matters" });
});

test("N% cuts at the newest request end that condenses at most N% of the conversation", () => {
  const events = threeExchanges();
  expect(planCompact(events, 40)).toMatchObject({ through: "q1", condenses: 9_999, condensable: 64_999, turns: 1 });
  expect(planCompact(events, 50)).toMatchObject({ through: "q2", condenses: 29_999, turns: 2 });
  expect(planCompact(events, 40)).not.toHaveProperty("share");
});

test("when even the first turn is over N%, the cut takes it and says its share", () => {
  expect(planCompact(threeExchanges(), 10)).toMatchObject({ through: "q1", share: 15 });
});

test("with no share, the cut is the newest request: only the last reply is kept", () => {
  expect(planCompact(threeExchanges())).toMatchObject({ through: "q3", condenses: 59_999, turns: 3 });
});

test("a cut never splits a turn: a reply whose parent is a reply is no request end", () => {
  const events = threeExchanges();
  const second = { ...event("msg.assistant", { executionId: "x-a3", model: "m", content: [], stopReason: "end_turn", usage: { input: 62_000, output: 10, cacheRead: 0, cacheWrite: 0 } }, "a3b"), parent: "a3" };
  expect(planCompact([...events, second])).toMatchObject({ through: "q3" });
});

test("the hint says what the cut condenses, keeps and costs at the full input price", () => {
  const events = threeExchanges();
  expect(compactHint(events, "40%")).toBe("Condenses ≈10k of 65k tokens (the first turn) and keeps ≈55k word for word · ≈ $0.02");
  expect(compactHint(events, "50% keep names")).toBe("Condenses ≈30k of 65k tokens (the first 2 turns) and keeps ≈35k word for word · ≈ $0.06");
  expect(compactHint(events, "10%")).toBe("Condenses ≈10k of 65k tokens (15%: the first turn alone is that long) and keeps ≈55k word for word · ≈ $0.02");
  expect(compactHint(events, "")).toBe("Condenses ≈60k of 65k tokens and keeps the last reply word for word · ≈ $0.12");
  expect(compactHint(events, "95%")).toContain("Pick a share from 10% to 90%");
});

// 65k of chat compacted whole, two replies sized under its summary, then Undo.
function undoneChat(): StoredEvent[] {
  const usage = { input: 60_000, output: 2_000, cacheRead: 0, cacheWrite: 0 };
  const chat = threeExchanges();
  const compaction = event("context.compacted", { how: "desk", by: "owner", through: "q3", model: "claude-sonnet-5-5", content: [], stopReason: "end_turn", usage, tokens: { before: 65_000, after: 7_000 } }, "cA");
  const underIt = [ask("four", "q4"), answer("a4", "q4", 8_000), ask("five", "q5"), answer("a5", "q5", 9_000)];
  return [...chat, compaction, ...underIt, event("context.compaction_undone", { compaction: "cA" })];
}

test("after an Undo, the page plans the cut desk makes, not one sized under the undone summary", () => {
  const view = undoneChat();
  for (const [plan, cut] of [[planCompact(view), wholeCut(view)], [planCompact(view, 40), percentCut(view, 40)]] as [Plan, Cut][]) {
    expect(plan).toMatchObject({ through: cut.through, condenses: cut.summarised - cut.pinned, condensable: cut.before - cut.pinned });
  }
  expect(compactHint(view, "")).toBe("Condenses ≈60k of 65k tokens and keeps the last reply word for word · ≈ $0.12");
  expect(compactHint(view, "40%")).toBe("Condenses ≈10k of 65k tokens (the first turn) and keeps ≈55k word for word · ≈ $0.02");
});

test("a keystroke in the focus doesn't plan the cut again: planning reads the whole chat", () => {
  let reads = 0;
  const view = new Proxy(threeExchanges(), {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  const first = compactHint(view, "40% k");
  expect(reads).toBeGreaterThan(0);
  reads = 0;
  expect(compactHint(view, "40% keep")).toBe(first);
  expect(reads).toBe(0);
});

test("the hint says when there is nothing to compact", () => {
  const events = threeExchanges();
  expect(compactHint(events.slice(0, 2), "")).toBe("Nothing to compact yet.");
  const compacted = event("context.compacted", { how: "desk", by: "owner", through: "q3", model: "m", content: [], stopReason: "end_turn", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, tokens: { before: 65_000, after: 6_000 } });
  expect(compactHint([...events, compacted], "")).toBe("Nothing new since the last compaction.");
});

test("the composer shows the hint while /compact is typed", () => {
  const store = storeWith(threeExchanges());
  const drafts = new Map([["desk.draft.t1", "/compact 40%"]]);
  (globalThis as any).sessionStorage = { getItem: (key: string) => drafts.get(key) ?? null, setItem() {}, removeItem() {} };
  try {
    const composer = <Composer store={store} thread="t1" running={false} events={store.viewOf("t1")} autoFocus={false} />;
    const html = renderToStaticMarkup(<StoreContext.Provider value={store}>{composer}</StoreContext.Provider>);
    expect(html).toContain("Condenses ≈10k of 65k tokens (the first turn)");
  } finally {
    delete (globalThis as any).sessionStorage;
  }
});

test("/compact posts the share, the focus and a clientId, and says nothing once compacted", async () => {
  const store = storeWith(threeExchanges());
  answerWith(() => Response.json({ outcome: "compacted", eventId: "c1" }));
  expect(await compactCommand.run({ store, thread: "t1" }, "40% keep file names")).toBeUndefined();
  expect(requests).toHaveLength(1);
  expect(requests[0]!.url).toBe("/api/threads/t1/compact");
  expect(requests[0]!.body).toMatchObject({ percent: 40, instructions: "keep file names" });
  expect(typeof requests[0]!.body.clientId).toBe("string");
});

test("/compact alone sends neither a share nor a focus", async () => {
  const store = storeWith(threeExchanges());
  await compactCommand.run({ store, thread: "t1" }, "");
  expect(Object.keys(requests[0]!.body)).toEqual(["clientId"]);
});

test("a bad share runs nothing, and the composer shows the words alone", async () => {
  const store = storeWith(threeExchanges());
  const error = await compactCommand.run({ store, thread: "t1" }, "5%").catch((err) => err);
  expect(String(error)).toBe("Pick a share from 10% to 90%, or /compact alone to condense everything but the last reply.");
  expect(requests).toHaveLength(0);
});

test("desk's refusal comes back in its words; Stop and an over share are noted", async () => {
  const store = storeWith(threeExchanges());
  answerWith(() => new Response("This chat is replying. Compact when the reply ends.", { status: 409 }));
  const refused = await compactCommand.run({ store, thread: "t1" }, "").catch((err) => err);
  expect(String(refused)).toBe("This chat is replying. Compact when the reply ends.");

  answerWith(() => Response.json({ outcome: "stopped" }));
  expect(await compactCommand.run({ store, thread: "t1" }, "")).toBe("Stopped. Nothing was compacted.");
  answerWith(() => Response.json({ outcome: "compacted", share: 15, eventId: "c1" }));
  expect(await compactCommand.run({ store, thread: "t1" }, "10%")).toBe("Condensed the oldest 15%: the first turn alone was that long.");
});

// A composer in a tab with its own sessionStorage, typed in as the owner does.
async function composer(store: Store) {
  const mounted = await mount(store, <Composer store={store} thread="t1" running={false} events={store.viewOf("t1")} autoFocus={false} />);
  const box = () => propsOf(mounted.page, (node) => node.tagName === "textarea");
  return {
    ...mounted,
    box,
    type: (value: string) => act(async () => box().onChange({ target: { value } })),
    enter: () => act(async () => box().onKeyDown({ key: "Enter", shiftKey: false, altKey: false, nativeEvent: { isComposing: false }, preventDefault() {} })),
  };
}

function fakeSessionStorage(): Map<string, string> {
  const stored = new Map<string, string>();
  (globalThis as any).sessionStorage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key) };
  return stored;
}

// desk holds the /compact answer until the summary is written, minutes on a long chat.
const holdsCompact = (request: { url: string }) => (request.url.endsWith("/compact") ? new Promise<Response>(() => {}) : Response.json({ eventId: "m1" }));
const running = (store: Store) => act(async () => store.apply({ type: "compaction.live", thread: "t1", state: "running", before: 65_000 }));

test("once desk has taken /compact, the composer sends the next message, which waits on desk's hold", async () => {
  fakeSessionStorage();
  const store = storeWith(threeExchanges());
  answerWith(holdsCompact);
  const one = await composer(store);
  try {
    await one.type("/compact");
    await one.enter();
    await running(store);
    await one.type("go on with the next file");
    await one.enter();
    expect(requests.filter((each) => each.url.endsWith("/messages")).map((each) => each.body.text)).toEqual(["go on with the next file"]);
  } finally {
    await one.done();
    delete (globalThis as any).sessionStorage;
  }
});

test("a message typed while /compact runs never becomes its focus after a reload", async () => {
  const stored = fakeSessionStorage();
  const store = storeWith(threeExchanges());
  answerWith(holdsCompact);
  const first = await composer(store);
  await first.type("/compact 40%");
  await first.enter();
  await running(store);
  await first.type("please carry on with the parser tests");
  await first.done();
  try {
    expect(stored.get("desk.draft.t1")).toBe("please carry on with the parser tests");
    // Taken by desk, so a later /compact 40% is a new one.
    expect(stored.has("desk.compact.t1")).toBe(false);
    const second = await composer(store);
    await second.enter();
    await second.done();
    expect(requests.filter((each) => each.url.endsWith("/compact")).map((each) => each.body.instructions)).toEqual([undefined]);
    expect(requests.filter((each) => each.url.endsWith("/messages"))).toHaveLength(1);
  } finally {
    delete (globalThis as any).sessionStorage;
  }
});
