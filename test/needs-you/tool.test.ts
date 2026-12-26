// needs_you (issue #140): the model's typed word that it needs the owner, and
// for what, lands in the chat's log as a needs.you event, which the request
// builder never sends; need "none" takes it back.
import { expect, test } from "bun:test";
import { NEXT_MAX, needsYouTool } from "../../src/needs-you/tool.ts";
import { threadEvents } from "../../src/store/events.ts";
import { redact, redactableTypes } from "../../src/store/redact.ts";
import { runTool } from "../../src/tools/registry.ts";
import type { ToolCtx } from "../../src/types.ts";
import { expectEachExtendsTheLast, peerDesk, workspaceDir } from "../peers/desk.ts";

const call = (input: object) => ({ text: "", toolCalls: [{ name: "needs_you", input }] });

test("a call writes what the chat needs into its log, and the next request is the last one extended", async () => {
  const desk = peerDesk();
  desk.chat("a", workspaceDir());
  desk.script("a", call({ need: "answer", next: "reply yes\n to  both" }), { text: "Waiting on you." });
  desk.say("a", "plan the move");
  await desk.allIdle("a");
  const started = desk.events("a", "tool.started")[0];
  expect(desk.events("a", "needs.you")).toEqual([{ need: "answer", next: "reply yes to both", call: started.callId }]);
  expect(started).toMatchObject({ name: "needs_you", title: "needs you: reply yes to both", kind: "other" });
  expect(desk.events("a", "tool.ended")[0]).toMatchObject({ status: "completed", output: 'desk shows the owner "Needs you: reply yes to both" on this chat until they reply. Stop here and wait for them.' });
  const requests = desk.requestsOf("a");
  expect(requests).toHaveLength(2);
  expectEachExtendsTheLast(requests);
  expect(JSON.stringify(requests[1])).not.toContain("needs.you");
});

test('need "none" takes it back with no next step', async () => {
  const desk = peerDesk();
  desk.chat("a", workspaceDir());
  desk.script("a", call({ need: "review", next: "look over the diff" }), call({ need: "none" }));
  desk.say("a", "go");
  await desk.allIdle("a");
  const calls = desk.events("a", "tool.started").map((each) => each.callId);
  expect(desk.events("a", "needs.you")).toEqual([{ need: "review", next: "look over the diff", call: calls[0] }, { need: "none", call: calls[1] }]);
  expect(desk.events("a", "tool.ended")[1]).toMatchObject({ status: "completed", output: "desk no longer shows that this chat needs the owner." });
});

// A secret the model wrote into next must leave the log with its call, as
// the call's ask and display do, and the event itself can be redacted.
test("redacting a needs_you call blanks the step it wrote, and the needs.you event is redactable", async () => {
  const desk = peerDesk();
  desk.chat("a", workspaceDir());
  desk.script("a", call({ need: "sign-in", next: "paste sk-live-4242 into the billing form" }), { text: "Waiting." });
  desk.say("a", "set up billing");
  await desk.allIdle("a");
  const started = threadEvents(desk.db, "a").find((each) => each.type === "tool.started")!;
  redact(desk.db, "node-a", desk.clock, started, "leaked key");
  const ended = threadEvents(desk.db, "a").find((each) => each.type === "tool.ended")!;
  redact(desk.db, "node-a", desk.clock, ended, "leaked key");
  const holders = threadEvents(desk.db, "a").filter((each) => JSON.stringify(each.data).includes("sk-live-4242"));
  expect(holders.map((each) => each.type)).toEqual([]);
  expect(desk.events("a", "needs.you")).toEqual([{ need: "sign-in", next: "[redacted]", call: (started.data as { callId: string }).callId }]);
  expect(redactableTypes).toContain("needs.you");
});

test("a need with no next step, an unknown need or a long step is refused, and writes nothing", async () => {
  const desk = peerDesk();
  desk.chat("a", workspaceDir());
  desk.script("a", call({ need: "approval" }), call({ need: "approval", next: "   " }), call({ need: "coffee", next: "make some" }), call({ need: "answer", next: "x".repeat(NEXT_MAX + 1) }));
  desk.say("a", "go");
  await desk.allIdle("a");
  expect(desk.events("a", "needs.you")).toEqual([]);
  const ended = desk.events("a", "tool.ended");
  expect(ended.map((each) => each.status)).toEqual(["error", "error", "error", "error"]);
  expect(ended[0].output).toContain("next says what the owner should do");
  expect(ended[3].output).toContain(`at most ${NEXT_MAX} characters`);
});

test("without desk's log, as outside a reply loop, it says it can't mark the chat", async () => {
  const ctx: ToolCtx = { workspace: "/", thread: "a", signal: new AbortController().signal, seen: new Map() };
  const result = await runTool([needsYouTool], { name: "needs_you", input: { need: "answer", next: "reply" } }, ctx);
  expect(result).toMatchObject({ status: "error", output: "desk can't mark this chat from here." });
});
