import { afterEach, beforeEach, expect, test } from "bun:test";
import type { SearchHit, TitleHit } from "../../src/search/index.ts";
import { appendEvent } from "../../src/store/events.ts";
import type { StoredEvent } from "../../src/types.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;
let thread: string;

beforeEach(async () => {
  desk = startDesk();
  const res = await desk.api("/api/threads", {});
  thread = ((await res.json()) as { id: string }).id;
});

afterEach(() => {
  desk.stop();
});

async function say(text: string): Promise<string> {
  const res = await desk.api(`/api/threads/${thread}/messages`, { text, clientId: crypto.randomUUID() });
  return ((await res.json()) as { eventId: string }).eventId;
}

async function search(q: string) {
  const res = await desk.api(`/api/search?q=${encodeURIComponent(q)}`);
  const found = res.ok ? ((await res.json()) as { titles: TitleHit[]; messages: SearchHit[] }) : { titles: [], messages: [] };
  return { res, hits: found.messages, titles: found.titles };
}

test("a message sent now is found by a word in it", async () => {
  const eventId = await say("Remind me about the quarterly invoice");
  const { res, hits } = await search("invoice");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(hits.find((hit) => hit.eventId === eventId)).toMatchObject({ thread });
});

test("a redacted message is not found any more", async () => {
  const eventId = await say("password is walrus-5512");
  expect((await search("walrus")).hits).toHaveLength(1);
  const redacted = await desk.api(`/api/threads/${thread}/redact`, { eventId, reason: "leak" });
  expect(redacted.status).toBe(200);
  expect((await search("walrus")).hits).toEqual([]);
});

test("a request with no session is refused", async () => {
  desk.stop();
  desk = startDesk({ signedIn: false });
  expect((await search("anything")).res.status).toBe(401);
});

test("a missing or oversized q is refused, and odd characters are only words", async () => {
  await say("plain words");
  expect((await desk.api("/api/search")).status).toBe(400);
  expect((await search("x".repeat(201))).res.status).toBe(400);
  for (const q of ['"', "*", "words OR", 'NEAR("a" "b")', "\u0000plain"]) {
    expect((await search(q)).res.status).toBe(200);
  }
});

test("part of an automatic title finds its chat, ahead of the messages that hold the words", async () => {
  const eventId = await say("Lisbon ferry times for Saturday");
  const fresh = ((await (await desk.api("/api/threads", {})).json()) as { id: string }).id;
  const { titles, hits } = await search("lisb");
  expect(titles).toMatchObject([{ thread, title: "Lisbon ferry times for Saturday" }]);
  expect(titles.some((hit) => hit.thread === fresh)).toBe(false);
  expect((await search("lisbon")).hits).toMatchObject([{ thread, eventId }]);
  expect(hits).toEqual([]);
  // A chat that still has the default title is no title hit.
  expect((await search("new thread")).titles).toEqual([]);
});

test("a hit in a long imported record loads the page around it: the messages before, then after", async () => {
  const record = "r1";
  const append = (type: string, data: unknown) => appendEvent(desk.db, desk.deps.node, desk.deps.clock, { thread: record, type, data });
  const imported = { source: "pi", id: "c1", batch: "b1", format: 1 };
  append("thread.created", { title: "Imported chat", model: "unknown", effort: "medium", system: "", tools: [], kind: "imported", provider: "imported", imported });
  for (let i = 0; i < 2000; i++) append("import.message", { i, role: "user", text: i === 1200 ? "where is the pangolin" : `message ${i}` });
  append("import.complete", { messages: 2000, hash: "h" });
  // Nothing above was published, so a message in another chat wakes the index.
  await say("anything");

  const [hit] = (await search("pangolin")).hits;
  expect(hit).toMatchObject({ thread: record });
  type Page = { messages: StoredEvent[]; next?: number | null; previous?: number | null };
  const page = async (query: string) => (await (await desk.api(`/api/imports/records/${record}/messages?${query}`)).json()) as Page;
  const indexes = (messages: StoredEvent[]) => messages.map((message) => (message.data as { i: number }).i);

  const above = await page(`before=${hit!.cursor + 1}&limit=100`);
  const below = await page(`after=${hit!.cursor}&limit=100`);
  expect(indexes(above.messages)).toEqual(Array.from({ length: 100 }, (_, n) => 1101 + n));
  expect(above.messages.at(-1)!.id).toBe(hit!.eventId);
  expect(indexes(below.messages)).toEqual(Array.from({ length: 100 }, (_, n) => 1201 + n));
  // Earlier pages go on from the first message shown, to the record's start.
  const earlier = await page(`before=${above.previous}&limit=200`);
  expect(indexes(earlier.messages)).toEqual(Array.from({ length: 200 }, (_, n) => 901 + n));
  const start = (await page("limit=1")).messages[0]!.cursor;
  expect(await page(`before=${start}`)).toEqual({ messages: [], previous: null });
  expect((await desk.api(`/api/imports/records/${record}/messages?before=0`)).status).toBe(400);
});
