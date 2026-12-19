// A provider that refuses background use (ChatGPT's plan, until the owner
// allows it) runs a chat only on the owner's own message: never on another
// chat's message, a resume after a restart or YOLO's next step, and each
// refusal says why in the chat (docs/spec/chatgpt.md, owner's decisions).
import { expect, test } from "bun:test";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { appendEvent } from "../../src/store/events.ts";
import { toApiTools, builtinTools } from "../../src/tools/registry.ts";
import type { Llm } from "../../src/types.ts";
import { peerDesk, workspaceDir } from "../peers/desk.ts";

// Chat A is on Claude; chat B is on "plan", whose provider refuses each cause by name.
function twoChats(scriptB: FakeTurn[] = []) {
  const asked: string[] = [];
  const scripts: Record<string, FakeTurn[]> = { a: [{ text: "", toolCalls: [{ name: "send_to_chat", input: { chat: "b", text: "hi" } }] }, { text: "sent" }], b: scriptB };
  const fake = createFakeLlm((req) => (asked.push(req.system), scripts[req.system]!.shift() ?? { text: "ok" }));
  const llm: Llm = { ...fake, backgroundRefusal: (provider, cause) => (provider === "plan" ? `Not run (${cause}).` : null) };
  const desk = peerDesk({ llm });
  const workspace = workspaceDir();
  desk.chat("a", workspace);
  const data = { title: "B", model: "m", effort: "medium", system: "b", workspace, tools: toApiTools(builtinTools), provider: "plan" };
  appendEvent(desk.db, "node-a", desk.clock, { thread: "b", type: "thread.created", data });
  return { desk, asked };
}
const endings = (desk: ReturnType<typeof peerDesk>) => desk.events("b", "execution.ended").map((data) => [data.outcome, data.error]);

test("another chat's message doesn't run it, and says why; the owner's own message does", async () => {
  const { desk, asked } = twoChats();
  desk.say("a", "tell B hi");
  await desk.until(() => desk.events("b", "execution.ended").length === 1);
  await desk.allIdle("a", "b");

  expect(endings(desk)).toEqual([["done", "Not run (peer)."]]);
  expect(asked).not.toContain("b");
  desk.say("b", "go on");
  await desk.until(() => desk.events("b", "execution.ended").length === 2);
  expect(endings(desk)[1]).toEqual(["done", undefined]);
  expect(asked).toContain("b");
});

test("a reply a restart cut isn't resumed on its own", async () => {
  const { desk, asked } = twoChats();
  appendEvent(desk.db, "node-a", desk.clock, { thread: "b", type: "msg.user", data: { text: "go", clientId: "go" } });
  appendEvent(desk.db, "node-a", desk.clock, { thread: "b", type: "execution.started", data: { executionId: "e1" } });
  desk.restart();
  await desk.until(() => desk.events("b", "execution.ended").length === 2);

  expect(endings(desk)).toEqual([["cut", undefined], ["done", "Not run (resume)."]]);
  expect(asked).toEqual([]);
});

test("in YOLO the owner's message is answered, and the next step desk would take alone isn't", async () => {
  const { desk, asked } = twoChats([{ text: "", toolCalls: [{ name: "list_files", input: {} }] }]);
  appendEvent(desk.db, "node-a", desk.clock, { thread: "b", type: "perm.mode_changed", data: { mode: "yolo", by: "owner", capTokens: 1_000_000 } });
  desk.say("b", "look around");
  await desk.until(() => desk.events("b", "execution.ended").length === 1);

  expect(asked).toEqual(["b"]);
  expect(desk.events("b", "tool.ended")).toHaveLength(1);
  expect(endings(desk)).toEqual([["done", "Not run (yolo)."]]);
});
