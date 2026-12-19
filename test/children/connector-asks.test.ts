// A connector call in a chat a model started: its "Always" covers the whole
// tool (docs/spec/connectors.md, decision 5), whether the chat works in its
// parent's folder or below it, and an owner's deny still binds it there.
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { appendEvent } from "../../src/store/events.ts";
import { builtinTools, toApiTools } from "../../src/tools/registry.ts";
import type { ChildOf, PermissionRule, ToolDef } from "../../src/types.ts";
import { peerDesk, workspaceDir } from "../peers/desk.ts";

const ran: unknown[] = [];
const base = builtinTools.find((def) => def.name === "read_file")!;
const notion: ToolDef = { ...base, name: "notion__notion-search", parse: (input) => input, run: async (input) => (ran.push(input), { output: "found" }) };
const tools = [...builtinTools, notion];
const search = (query: string) => ({ text: "", toolCalls: [{ name: "notion__notion-search", input: { query } }] });

function childIn(folder: "same" | "sub", owner: PermissionRule[] = []) {
  ran.length = 0;
  const desk = peerDesk({ ownerRules: () => owner }, tools);
  const w = workspaceDir();
  desk.chat("a", w);
  mkdirSync(join(w, "sub"));
  const parent: ChildOf = { thread: "a", by: "model", depth: 1, call: "call-c", execution: "e-a", budget: 1000 };
  const workspace = folder === "sub" ? join(w, "sub") : w;
  const data = { title: "c", model: "m", effort: "medium", system: "c", workspace, tools: toApiTools(tools), parent };
  appendEvent(desk.db, "node-a", desk.clock, { thread: "c", type: "thread.created", data });
  return desk;
}

for (const folder of ["same", "sub"] as const) {
  test(`in the ${folder} folder, Always on a connector tool holds for its next call with other arguments`, async () => {
    const desk = childIn(folder);
    desk.script("c", search("roadmap"), search("budget"), { text: "done" });
    desk.say("c", "search twice");
    await desk.until(() => desk.events("c", "perm.asked").length === 1);
    desk.replies().answer("c", desk.events("c", "perm.asked")[0]!.askId, "allow_always");
    await desk.allIdle("c");
    expect(desk.events("c", "perm.asked")).toHaveLength(1);
    expect(desk.events("c", "perm.rule").map((data) => data.rule)).toEqual([{ tool: "notion__notion-search", match: "", effect: "allow" }]);
    expect(ran).toEqual([{ query: "roadmap" }, { query: "budget" }]);
  });
}

test("an owner's deny on the server still refuses the call in a chat below its parent's folder", async () => {
  const desk = childIn("sub", [{ tool: "notion__*", effect: "deny" }]);
  desk.script("c", search("roadmap"), { text: "done" });
  desk.say("c", "search");
  await desk.allIdle("c");
  expect(desk.events("c", "perm.asked")).toHaveLength(0);
  expect(ran).toEqual([]);
});
