import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { appendEvent } from "../../src/store/events.ts";
import { builtinTools } from "../../src/tools/registry.ts";
import type { PermissionRule, ToolDef } from "../../src/types.ts";
import { startDesk } from "../http/server.ts";
import { peerDesk, readIt, workspaceDir } from "./desk.ts";

// Stands in for run_command, so nothing is spawned.
const ran: string[] = [];
const command: ToolDef = { ...builtinTools.find((def) => def.name === "run_command")!, run: async (input) => (ran.push(input.command), { output: "ran" }) };
const tools = builtinTools.map((def) => (def.name === "run_command" ? command : def));
const curl = { text: "", toolCalls: [{ name: "run_command", input: { command: "curl -sI https://example.com", network: true } }] };
const send = (text: string) => ({ text: "", toolCalls: [{ name: "send_to_chat", input: { chat: "b", text } }] });

function chats(owner: PermissionRule[]) {
  const desk = peerDesk({ ownerRules: () => owner }, tools);
  const w = workspaceDir();
  desk.chat("a", w);
  desk.chat("b", w);
  // Earlier, B's owner answered a network ask with "Always for this thread".
  appendEvent(desk.db, "node-a", desk.clock, { thread: "b", type: "perm.rule", data: { rule: { tool: "run_command", match: "network", effect: "allow" } } });
  desk.script("a", send("please curl"), { text: "sent" });
  return desk;
}

test("working for another chat, B's own Always rule doesn't apply: the command asks, says who caused it, and can't be allowed always", async () => {
  ran.length = 0;
  const desk = chats([]);
  desk.script("b", readIt, curl, { text: "done" });
  desk.say("a", "ask B to curl");
  await desk.until(() => desk.events("b", "perm.asked").length === 1);
  const [ask] = desk.events("b", "perm.asked");
  expect(ask).toMatchObject({ tool: "run_command", once: true, peer: { sender: "a", title: "A", trusted: false } });
  expect(ran).toEqual([]);
  expect(desk.replies().answer("b", ask.askId, "allow_always")).toBe("once");
  expect(desk.replies().answer("b", ask.askId, "allow_once")).toBe("answered");
  await desk.allIdle("b");
  expect(ran).toEqual(["curl -sI https://example.com"]);
  expect(desk.events("b", "perm.rule")).toHaveLength(1);

  // The same rule still lets B's owner run it without asking.
  desk.script("b", curl, { text: "done" });
  desk.say("b", "curl it yourself");
  await desk.allIdle("b");
  expect(ran).toHaveLength(2);
  expect(desk.events("b", "perm.asked")).toHaveLength(1);
});

test("working for another chat, a write asks even though writes are allowed, and a deny in the owner's file still denies", async () => {
  const desk = chats([{ tool: "*", effect: "allow" }, { tool: "run_command", effect: "deny" }]);
  desk.script("b", readIt, { text: "", toolCalls: [{ name: "write_file", input: { path: "x.txt", content: "x" } }] }, curl, { text: "done" });
  desk.say("a", "ask B to write");
  await desk.until(() => desk.events("b", "perm.asked").length === 1);
  expect(desk.events("b", "perm.asked")[0]).toMatchObject({ tool: "write_file", reason: "A message from another chat caused this write_file." });
  desk.replies().answer("b", desk.events("b", "perm.asked")[0].askId, "deny");
  await desk.allIdle("b");
  expect(desk.events("b", "tool.ended").map((data) => data.output)).toContain("A permission rule refused this.");
  expect(desk.events("b", "perm.asked")).toHaveLength(1);
});

test("the answer route refuses Always on an ask that can only be allowed once", async () => {
  const desk = startDesk();
  desk.asks["peer-ask"] = "once" as never;
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "t1", type: "thread.created", data: { title: "T", model: "m", effort: "medium", system: "s" } });
  const res = await desk.api("/api/threads/t1/permissions/peer-ask", { decision: "allow_always" });
  expect(res.status).toBe(409);
  desk.stop();
});
