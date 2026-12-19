// A /btw about part of one message: the quote rides on the side question's
// own first message, checked at the route, and main's history is untouched.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import type { LlmRequest } from "../../src/types.ts";
import { type Core, startDesk } from "./server.ts";

const saved = { home: process.env.HOME, deskHome: config.home };
beforeAll(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-btw-quote-home-")));
  config.home = join(process.env.HOME, ".desk");
});
afterAll(() => {
  process.env.HOME = saved.home;
  config.home = saved.deskHome;
});

let desk: ReturnType<typeof startDesk>;
afterEach(() => desk.stop());

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const add = (thread: string, type: string, data: unknown, parent?: string) => appendEvent(desk.db, "node-test", desk.deps.clock, { thread, type, data, parent });
const ofType = (thread: string, type: string): any[] => threadEvents(desk.db, thread).filter((event) => event.type === type).map((event) => event.data);
const btw = (thread: string, body: object = {}) => desk.api(`/api/threads/${thread}/btw`, { text: "why?", clientId: crypto.randomUUID(), ...body });
const statusAndBody = async (res: Response) => [res.status, res.ok ? await res.json() : await res.text()];

// "main" with one exchange: the owner's message and the model's reply.
function createMain() {
  add("main", "thread.created", { title: "Main", model: "fake", effort: "medium", system: "Be brief.", workspace: desk.deps.defaults.workspace });
  const asked = add("main", "msg.user", { text: "first", clientId: "u1" });
  const content = [{ type: "text", text: "The cache holds seen ids.\nIt never shrinks.", citations: null }];
  const reply = add("main", "msg.assistant", { executionId: "e1", model: "fake", content, stopReason: "end_turn", usage }, asked.id);
  return { asked, reply };
}

test("a quoted side question asks about that part, and is named from the question alone", async () => {
  const requests: LlmRequest[] = [];
  const llm = createFakeLlm((req) => {
    requests.push(structuredClone(req));
    return { text: "ok" };
  });
  let replies!: ReturnType<typeof createReplies>;
  desk = startDesk({
    replies: (core: Core) => (replies = createReplies({ ...core, node: "node-test", llm, maxTokens: 1000, tools: [], ownerRules: () => [], limits: () => DEFAULT_LIMITS })),
  });
  const { reply } = createMain();
  const before = threadEvents(desk.db, "main");
  const quote = { event: reply.id, text: "seen ids.\nIt never", offset: 10 };
  const [status, { thread }] = await statusAndBody(await btw("main", { text: "why not?", quote }));
  expect(status).toBe(200);
  for (let i = 0; i < 2000 && replies.isRunning(thread); i++) await Bun.sleep(2);

  const text = "About this part:\n> seen ids.\n> It never\n\nwhy not?";
  expect(ofType(thread, "msg.user")).toEqual([{ text, clientId: expect.any(String), quote }]);
  expect(ofType(thread, "thread.renamed")).toEqual([{ title: "why not?", auto: true }]);
  const asked = requests.at(-1)!.messages.at(-1)!.content as { text: string }[];
  expect(asked[0]!.text).toBe(text);
  expect(threadEvents(desk.db, "main")).toEqual(before);
});

test("a quote is checked at the route", async () => {
  desk = startDesk();
  const { asked, reply } = createMain();
  const quoted = (quote: object) => btw("main", { quote: { event: reply.id, text: "seen", ...quote } });
  expect((await quoted({ text: "" })).status).toBe(400);
  expect((await quoted({ text: "   " })).status).toBe(400);
  expect((await quoted({ text: "x".repeat(2001) })).status).toBe(400);
  expect((await quoted({ offset: -1 })).status).toBe(400);
  expect((await quoted({ event: "" })).status).toBe(400);
  const notHere = [400, "The quoted message isn't in this chat before this point."];
  expect(await statusAndBody(await quoted({ event: "no-such-event" }))).toEqual(notHere);
  // Another chat's message isn't in this one's view.
  add("other", "thread.created", { title: "Other", model: "fake", effort: "medium", system: "" });
  const elsewhere = add("other", "msg.user", { text: "seen", clientId: "o1" });
  expect(await statusAndBody(await quoted({ event: elsewhere.id }))).toEqual(notHere);
  // A line desk wrote for a message from another chat isn't the owner's.
  const released = add("main", "msg.user", { text: "seen", clientId: "p1", from: { peer: "m1" } });
  expect(await statusAndBody(await quoted({ event: released.id }))).toEqual(notHere);
  expect((await quoted({ event: asked.id })).status).toBe(200);
});

test("a subtask ignores a quote, and redacting the question removes it", async () => {
  desk = startDesk();
  const { reply } = createMain();
  const quote = { event: reply.id, text: "sk-secret" };
  const [, { thread: task }] = await statusAndBody(await desk.api("/api/threads/main/subtask", { text: "go", clientId: "s1", quote }));
  expect(ofType(task, "msg.user")).toEqual([{ text: "go", clientId: "s1" }]);

  const [, { thread }] = await statusAndBody(await btw("main", { quote }));
  const question = threadEvents(desk.db, thread).find((event) => event.type === "msg.user")!;
  expect((await desk.api(`/api/threads/${thread}/redact`, { eventId: question.id, reason: "leak" })).status).toBe(200);
  expect(JSON.stringify(threadEvents(desk.db, thread))).not.toContain("sk-secret");
});

test("redacting a quoted message blanks the side questions that quote it", async () => {
  const requests: LlmRequest[] = [];
  const llm = createFakeLlm((req) => {
    requests.push(structuredClone(req));
    return { text: "ok" };
  });
  let replies!: ReturnType<typeof createReplies>;
  desk = startDesk({
    replies: (core: Core) => (replies = createReplies({ ...core, node: "node-test", llm, maxTokens: 1000, tools: [], ownerRules: () => [], limits: () => DEFAULT_LIMITS })),
  });
  createMain();
  const leaked = add("main", "msg.user", { text: "my key is sk-SECRET123 ok", clientId: "u2" });
  const quote = { event: leaked.id, text: "sk-SECRET123", offset: 10 };
  const [, { thread }] = await statusAndBody(await btw("main", { text: "what is this?", quote }));
  const settle = async () => {
    for (let i = 0; i < 2000 && replies.isRunning(thread); i++) await Bun.sleep(2);
  };
  await settle();
  const question = threadEvents(desk.db, thread).find((event) => event.type === "msg.user")!;

  expect((await desk.api("/api/threads/main/redact", { eventId: leaked.id, reason: "leak" })).status).toBe(200);
  expect(JSON.stringify(threadEvents(desk.db, thread))).not.toContain("SECRET");
  expect(ofType(thread, "event.redacted")).toEqual([{ target: question.id, reason: "leak" }]);
  expect(ofType(thread, "thread.renamed")).toEqual([{ title: "[redacted]", auto: true }]);
  expect(desk.db.query("SELECT title FROM threads WHERE id = ?").get(thread)).toEqual({ title: "[redacted]" });

  await desk.api(`/api/threads/${thread}/messages`, { text: "and?", clientId: "u3" });
  await settle();
  expect(requests.length).toBe(2);
  expect(JSON.stringify(requests.at(-1))).not.toContain("SECRET");
});
