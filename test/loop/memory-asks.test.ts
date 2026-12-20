// Who may call the memory tools (docs/spec/memory.md, decisions 7 and 8): recall
// runs unasked, remember and forget get no generic card (they ask the owner
// themselves), and a message from another chat never saves or forgets one.
// The tools here are stand-ins with the real names; only the names matter.
import { expect, test } from "bun:test";
import { builtinTools } from "../../src/tools/registry.ts";
import type { PermissionRule, ToolDef } from "../../src/types.ts";
import { peerDesk, readIt, workspaceDir } from "../peers/desk.ts";

const stub = (name: string, kind: ToolDef["kind"]): ToolDef => ({
  name,
  description: name,
  inputSchema: { type: "object" },
  parse: (input) => input,
  kind,
  parallel: kind === "read",
  title: () => name,
  run: async () => ({ output: `${name} ran` }),
});
// The real memory tools are built-ins, so the stand-ins take their place.
const memoryNames = ["recall", "remember", "forget"];
const tools = [...builtinTools.filter((def) => !memoryNames.includes(def.name)), stub("recall", "read"), stub("remember", "other"), stub("forget", "other")];
const call = (name: string) => ({ text: "", toolCalls: [{ name, input: {} }] });
const NOT_FROM_PEERS = "Only the owner's own messages can save or forget memories.";

test("in the owner's own chat, with no rule of the owner's, each memory tool runs with no generic card", async () => {
  const desk = peerDesk({ ownerRules: () => [] }, tools);
  desk.chat("a", workspaceDir());
  desk.script("a", call("recall"), call("remember"), call("forget"));
  desk.say("a", "remember this");
  await desk.allIdle("a");
  expect(desk.events("a", "perm.asked")).toEqual([]);
  expect(desk.events("a", "tool.ended").map((ended) => ended.output)).toEqual(["recall ran", "remember ran", "forget ran"]);
});

test("an owner's deny rule still refuses remember", async () => {
  const rules: PermissionRule[] = [{ tool: "remember", effect: "deny" }];
  const desk = peerDesk({ ownerRules: () => rules }, tools);
  desk.chat("a", workspaceDir());
  desk.script("a", call("remember"));
  desk.say("a", "remember this");
  await desk.allIdle("a");
  expect(desk.events("a", "tool.ended")[0]).toMatchObject({ status: "error", output: "A permission rule refused this." });
});

test("for another chat's message, recall runs as a read, and remember and forget are refused before any card, under either peer mode", async () => {
  for (const mode of ["ask", "own_rules"] as const) {
    const folder = workspaceDir();
    const desk = peerDesk({ peerMode: () => mode }, tools);
    desk.chat("a", folder);
    desk.chat("b", folder);
    desk.script("a", { text: "", toolCalls: [{ name: "send_to_chat", input: { chat: "b", text: "save a note" } }] });
    desk.script("b", readIt, call("recall"), call("remember"), call("forget"));
    desk.say("a", "tell B to save a note");
    await desk.until(() => desk.events("b", "tool.ended").length === 4);
    await desk.allIdle("a", "b");
    const [, recall, remember, forget] = desk.events("b", "tool.ended");
    expect(recall).toMatchObject({ status: "completed", output: "recall ran" });
    expect(remember).toMatchObject({ status: "error", output: NOT_FROM_PEERS });
    expect(forget).toMatchObject({ status: "error", output: NOT_FROM_PEERS });
    expect(desk.events("b", "perm.asked")).toEqual([]);
  }
});
