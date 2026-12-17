import { afterEach, beforeEach, expect, test } from "bun:test";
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
  return { res, hits: res.ok ? ((await res.json()) as { thread: string; eventId: string; snippet: string }[]) : [] };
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
