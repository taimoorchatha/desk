// How asks.ts treats chats under chats: a chat a model started borrows the
// Always answers of the chats above it in its folder; start_chat never runs
// for another chat's message; read_chat is a read there.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendEvent } from "../../src/store/events.ts";
import { builtinTools, toApiTools } from "../../src/tools/registry.ts";
import type { ChildOf, PermissionRule, ToolDef } from "../../src/types.ts";
import { peerDesk, readIt, workspaceDir } from "../peers/desk.ts";

const ran: string[] = [];
const base = builtinTools.find((def) => def.name === "read_file")!;
const fake = (name: string): ToolDef => ({ ...base, name, parse: (input) => input, run: async () => (ran.push(name), { output: `${name} ran` }) });
const command: ToolDef = { ...builtinTools.find((def) => def.name === "run_command")!, run: async (input) => (ran.push(input.command), { output: "ran" }) };
const stand = new Map([["run_command", command], ["start_chat", fake("start_chat")], ["read_chat", fake("read_chat")]]);
const tools = builtinTools.map((def) => stand.get(def.name) ?? def);
const curl = { text: "", toolCalls: [{ name: "run_command", input: { command: "curl -sI https://example.com", network: true } }] };
const curlAlways: PermissionRule = { tool: "run_command", match: "network", effect: "allow" };

function family(owner: PermissionRule[]) {
  ran.length = 0;
  const desk = peerDesk({ ownerRules: () => owner }, tools);
  const w = workspaceDir();
  desk.chat("a", w);
  appendEvent(desk.db, "node-a", desk.clock, { thread: "a", type: "perm.rule", data: { rule: curlAlways } });
  // A chat under a: its thread.created as start_chat or the owner's route writes it.
  function under(id: string, by: ChildOf["by"], workspace = w) {
    const parent: ChildOf = { thread: "a", by, depth: 1, ...(by === "model" ? { call: `call-${id}`, execution: "e-a", budget: 1000 } : {}) };
    const data = { title: id, model: "m", effort: "medium", system: id, workspace, tools: toApiTools(tools), parent };
    appendEvent(desk.db, "node-a", desk.clock, { thread: id, type: "thread.created", data });
  }
  return { desk, under, w };
}

test("a chat a model started runs what its parent allowed Always in the same folder; the owner's own child and one elsewhere ask", async () => {
  const { desk, under } = family([]);
  under("c", "model");
  under("o", "owner");
  under("x", "model", workspaceDir());
  for (const id of ["c", "o", "x"]) {
    desk.script(id, curl, { text: "done" });
    desk.say(id, "curl it");
  }
  await desk.until(() => desk.events("o", "perm.asked").length === 1 && desk.events("x", "perm.asked").length === 1);
  await desk.allIdle("c");
  expect(ran).toEqual(["curl -sI https://example.com"]);
  expect(desk.events("c", "perm.asked")).toEqual([]);
  // Always in the child lands on the child, never on its parent.
  desk.replies().answer("x", desk.events("x", "perm.asked")[0].askId, "allow_always");
  await desk.allIdle("x");
  expect(desk.events("x", "perm.rule").map((data) => data.rule)).toEqual([curlAlways]);
  expect(desk.events("a", "perm.rule")).toHaveLength(1);
});

test("working for another chat's message, start_chat is refused before any card and read_chat runs unasked", async () => {
  const { desk, w } = family([{ tool: "*", effect: "allow" }]);
  desk.chat("b", w);
  desk.script("a", { text: "", toolCalls: [{ name: "send_to_chat", input: { chat: "b", text: "start one" } }] }, { text: "sent" });
  const calls = [{ name: "start_chat", input: { task: "t" } }, { name: "read_chat", input: { chat: "c" } }];
  desk.script("b", readIt, { text: "", toolCalls: calls }, { text: "done" });
  desk.say("a", "ask b");
  await desk.allIdle("a");
  await desk.until(() => desk.events("b", "tool.ended").length === 3);
  await desk.allIdle("b");
  const outputs = desk.events("b", "tool.ended").map((data) => data.output);
  expect(outputs.slice(1)).toEqual(["Only the owner's own messages can start chats under this one.", "read_chat ran"]);
  expect(ran).toEqual(["read_chat"]);
  expect(desk.events("b", "perm.asked")).toEqual([]);
});

test("the owner's path rules bind a chat a model started in a subfolder as its parent sees them; one the owner started there is its own", async () => {
  const deny: PermissionRule = { tool: "write_file", match: "sub/*", effect: "deny" };
  const { desk, under, w } = family([deny]);
  const sub = join(w, "sub");
  mkdirSync(sub);
  under("c", "model", sub);
  under("o", "owner", sub);
  const write = (content: string) => ({ text: "", toolCalls: [{ name: "write_file", input: { path: "key.txt", content } }] });
  desk.script("c", write("from c"), { text: "done" });
  desk.say("c", "write it");
  await desk.allIdle("c");
  expect(desk.events("c", "tool.ended")[0].output).toBe("A permission rule refused this.");
  expect(existsSync(join(sub, "key.txt"))).toBe(false);

  desk.script("o", write("from o"), { text: "done" });
  desk.say("o", "write it");
  await desk.allIdle("o");
  expect(readFileSync(join(sub, "key.txt"), "utf8")).toBe("from o");
});

test("an ask the owner's rules make from the parent's folder shows a card in the child, which Always there settles", async () => {
  const { desk, under, w } = family([{ tool: "read_file", match: "sub/*", effect: "ask" }]);
  const sub = join(w, "sub");
  mkdirSync(sub);
  writeFileSync(join(sub, "notes.txt"), "hi");
  under("c", "model", sub);
  const read = { text: "", toolCalls: [{ name: "read_file", input: { path: "notes.txt" } }] };
  desk.script("c", read, read, { text: "done" });
  desk.say("c", "read it twice");
  await desk.until(() => desk.events("c", "perm.asked").length === 1);
  const [asked] = desk.events("c", "perm.asked");
  expect([asked.reason, asked.asks]).toEqual(["The owner's rules ask about this path as seen from the folder of a chat above this one.", ["notes.txt"]]);
  desk.replies().answer("c", asked.askId, "allow_always");
  await desk.allIdle("c");
  expect(desk.events("c", "perm.asked")).toHaveLength(1);
  expect(desk.events("c", "tool.ended").map((data) => data.status)).toEqual(["completed", "completed"]);
});
