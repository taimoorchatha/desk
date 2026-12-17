// Where you may fork, checked against the corpus's real requests: "Retry",
// "Edit" with the same text and "Branch from here" followed by the message
// that came next each send what the thread itself sent.
import { beforeAll, expect, test } from "bun:test";
import { forkPoint, lastCompleteItem } from "../../src/branches/view.ts";
import { buildRequest, conversationOrder } from "../../src/loop/request.ts";
import { appendEvent } from "../../src/store/events.ts";
import type { EventData, StoredEvent } from "../../src/types.ts";
import { buildCorpus, type Corpus, fork, MAX_TOKENS, viewOf } from "./corpus.ts";

let corpus: Corpus;
beforeAll(async () => {
  corpus = await buildCorpus();
});

// The first request whose conversation held the item.
function firstSentWith(id: string) {
  return corpus.sent.find(({ log }) => conversationOrder(log).some((item) => item.id === id))!;
}
function pointAt(log: StoredEvent[], at: string, how: "after" | "edit") {
  const point = forkPoint(log, at, how);
  if ("refused" in point) throw new Error(point.refused);
  return point;
}
// A branch forked at the point, then sent `text` as your message: its request.
function branchRequest(log: StoredEvent[], point: { after: string | null; through: string }, text?: string) {
  const branch = fork(corpus, point);
  if (text !== undefined) appendEvent(corpus.db, "node-a", corpus.clock, { thread: branch, type: "msg.user", data: { text, clientId: branch } });
  return buildRequest(viewOf(corpus, branch, log), { maxTokens: MAX_TOKENS });
}
const textOf = (message: StoredEvent) => (message.data as EventData["msg.user"]).text;

test("Retry, and Edit with the same text, send the thread's first request that held the message", () => {
  const messages = corpus.log.filter((event) => event.type === "msg.user");
  expect(messages).toHaveLength(9);
  for (const { id } of messages) {
    const { request, log } = firstSentWith(id);
    const message = log.find((event) => event.id === id)!;
    expect(branchRequest(log, pointAt(log, id, "after"))).toEqual(request);
    const isReleased = (message.data as EventData["msg.user"]).from !== undefined;
    if (isReleased) continue;
    expect(branchRequest(log, pointAt(log, id, "edit"), textOf(message))).toEqual(request);
  }
});

test("Branch from here, then the message that came next, sends the thread's request with it", () => {
  const order = conversationOrder(corpus.log);
  // A note or a change made after the fork point isn't inherited, so those
  // points would rightly differ.
  const changes = ["msg.system", "checkpoint.restored", "thread.effort_changed", "thread.model_changed"];
  let tested = 0;
  for (const reply of order.filter((item) => item.type === "msg.assistant")) {
    const next = order.slice(order.indexOf(reply) + 1).find((item) => item.type !== "tool.ended");
    if (next?.type !== "msg.user") continue;
    const { request, log } = firstSentWith(next.id);
    const point = pointAt(log, reply.id, "after");
    expect(point.after).toBe(reply.id);
    const read = log.findIndex((event) => event.id === point.through);
    const changedAfter = log.slice(read + 1).some((event) => changes.includes(event.type));
    if (changedAfter) continue;
    expect(branchRequest(log, point, textOf(next))).toEqual(request);
    tested++;
  }
  expect(tested).toBe(3);
});

test("forkPoint refuses a waiting message, a running step, and what isn't yours to edit", () => {
  const byText = (text: string) => corpus.log.find((event) => event.type === "msg.user" && textOf(event) === text)!;
  const queued = byText("queued");
  const steer = byText("also this");
  const firstReply = corpus.log.find((event) => event.type === "msg.assistant")!;
  const released = corpus.log.find((event) => event.type === "msg.user" && (event.data as EventData["msg.user"]).from)!;
  const upTo = (cursor: number) => corpus.log.filter((event) => event.cursor <= cursor);

  const waiting = { refused: "This message is waiting for the reply before it. Branch from it when that reply ends." };
  expect(forkPoint(upTo(queued.cursor + 1), queued.id, "after")).toEqual(waiting);
  expect(forkPoint(upTo(queued.cursor + 1), queued.id, "edit")).toEqual(waiting);
  // Two of the first step's three calls have ended.
  const running = { refused: "This step is still running. Branch from it when it ends." };
  expect(forkPoint(upTo(12), firstReply.id, "after")).toEqual(running);
  expect(forkPoint(upTo(12), steer.id, "edit")).toEqual(running);
  const notYours = { refused: "Only your own messages can be edited in a new branch." };
  expect(forkPoint(corpus.log, released.id, "edit")).toEqual(notYours);
  expect(forkPoint(corpus.log, firstReply.id, "edit")).toEqual(notYours);
  const result = corpus.log.find((event) => event.type === "tool.ended")!;
  expect(forkPoint(corpus.log, result.id, "after")).toEqual({ refused: "Branch from a message or a reply." });
});

test("lastCompleteItem is the newest item outside the step still running", () => {
  const upTo = (cursor: number) => corpus.log.filter((event) => event.cursor <= cursor);
  const idAt = (cursor: number) => corpus.log.find((event) => event.cursor === cursor)!.id;
  expect(lastCompleteItem(upTo(1))).toBeNull();
  expect(lastCompleteItem(upTo(3))).toBe(idAt(2));
  // The first step is running: its reply and the steer placed after it wait.
  expect(lastCompleteItem(upTo(12))).toBe(idAt(2));
  // Once its calls end, the reply stands for its results; then the steer.
  expect(lastCompleteItem(upTo(15))).toBe(idAt(4));
  expect(lastCompleteItem(corpus.log)).toBe(corpus.log.findLast((event) => event.type === "msg.assistant")!.id);
});
