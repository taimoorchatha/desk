// A call a restart cut ends in its tool's own words when the tool has them
// (ToolDef.onRestart), unless its card was still open: then it never ran.
import { expect, test } from "bun:test";
import { builtinTools } from "../../src/tools/registry.ts";
import type { PermissionRule, ToolDef } from "../../src/types.ts";
import { peerDesk, workspaceDir } from "../peers/desk.ts";

const GENERIC = "desk restarted before this finished; it may or may not have taken effect";
const base = builtinTools.find((def) => def.name === "read_file")!;
const hangs = (name: string, extra: Partial<ToolDef> = {}): ToolDef => ({ ...base, name, parse: (input) => input, parallel: false, run: () => new Promise(() => {}), ...extra });
const waiter = hangs("waiter", { onRestart: (started, thread) => `restarted while ${thread} waited, call ${started.callId}` });
const startChat = hangs("start_chat", { onRestart: () => "the tool's own words" });
const plain = hangs("plain");

function cutDesk(owner: PermissionRule[]) {
  const others = builtinTools.filter((def) => def.name !== "start_chat");
  const desk = peerDesk({ ownerRules: () => owner }, [...others, waiter, startChat, plain]);
  desk.chat("a", workspaceDir());
  return desk;
}

test("a running call of a tool with onRestart ends in its words; the step's other calls get the generic line", async () => {
  const desk = cutDesk([{ tool: "*", effect: "allow" }]);
  desk.script("a", { text: "", toolCalls: [{ name: "waiter", input: {} }, { name: "plain", input: {} }] });
  desk.say("a", "go");
  await desk.until(() => desk.events("a", "tool.started").length === 2);
  desk.restart();
  await desk.allIdle("a");
  const [first, second] = desk.events("a", "tool.started");
  const outputs = desk.events("a", "tool.ended").map((ended) => [ended.callId, ended.status, ended.output]);
  expect(outputs).toEqual([
    [first.callId, "aborted", `restarted while a waited, call ${first.callId}`],
    [second.callId, "aborted", GENERIC],
  ]);
  expect(desk.events("a", "execution.ended")[0].outcome).toBe("cut");
});

test("a call whose card was open never ran, so it gets the not-run line, never the tool's own words", async () => {
  const desk = cutDesk([{ tool: "start_chat", effect: "ask" }, { tool: "waiter", effect: "ask" }]);
  desk.script("a", { text: "", toolCalls: [{ name: "start_chat", input: {} }] });
  desk.say("a", "start");
  await desk.until(() => desk.events("a", "perm.asked").length === 1);
  desk.restart();
  await desk.allIdle("a");
  expect(desk.events("a", "tool.ended")[0].output).toBe("desk restarted while the owner's card was open, so no chat was started.");
  expect(desk.events("a", "perm.answered")[0].decision).toBe("cancelled");

  desk.script("a", { text: "", toolCalls: [{ name: "waiter", input: {} }] });
  desk.say("a", "wait");
  await desk.until(() => desk.events("a", "perm.asked").length === 2);
  desk.restart();
  await desk.allIdle("a");
  expect(desk.events("a", "tool.ended")[1].output).toBe(GENERIC);
});

test("a call queued behind one still running, or behind an open card, never ran, so it gets the generic line", async () => {
  const desk = cutDesk([{ tool: "*", effect: "allow" }, { tool: "plain", effect: "ask" }]);
  desk.script("a", { text: "", toolCalls: [{ name: "waiter", input: {} }, { name: "waiter", input: {} }] });
  desk.say("a", "go");
  await desk.until(() => desk.events("a", "tool.started").length === 2);
  desk.restart();
  await desk.allIdle("a");
  const [first] = desk.events("a", "tool.started");
  expect(desk.events("a", "tool.ended").map((ended) => ended.output)).toEqual([`restarted while a waited, call ${first.callId}`, GENERIC]);

  desk.script("a", { text: "", toolCalls: [{ name: "plain", input: {} }, { name: "waiter", input: {} }] });
  desk.say("a", "ask first");
  await desk.until(() => desk.events("a", "perm.asked").length === 1);
  desk.restart();
  await desk.allIdle("a");
  expect(desk.events("a", "tool.ended").slice(2).map((ended) => ended.output)).toEqual([GENERIC, GENERIC]);
});
