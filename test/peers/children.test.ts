// The reply loop's seam starts chats under a chat and reads them back
// (docs/spec/child-chats.md, CCE), end to end on the fake model.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { appendEvent } from "../../src/store/events.ts";
import { builtinTools } from "../../src/tools/registry.ts";
import type { LlmRequest, ToolDef } from "../../src/types.ts";
import { tempFolders } from "../children/kit.ts";
import { announced, peerDesk } from "./desk.ts";

const { ws, sub } = tempFolders();

test("a model starts a chat under its own, waits for its report, and list_chats marks it", async () => {
  const parent: FakeTurn[] = [
    { text: "", toolCalls: [{ name: "start_chat", input: { task: "Count the lines", title: "Lines", wait: true } }] },
    { text: "", toolCalls: [{ name: "list_chats", input: {} }] },
    { text: "done" },
  ];
  const child: FakeTurn[] = [{ text: "It has 42 lines." }];
  // A child on its parent's model and folder pins its parent's system prompt,
  // so the task in its first message tells the two apart.
  const llm = createFakeLlm((req) => {
    const isChild = JSON.stringify(req.messages[0]).includes("started this chat and gave it the task below");
    return (isChild ? child : parent).shift() ?? { text: "ok" };
  });
  const desk = peerDesk({ llm });
  desk.chat("a", ws, "Parent");
  desk.say("a", "start one");
  await desk.until(() => desk.events("a", "tool.ended").length === 2);
  await desk.allIdle("a");

  const id = desk.db.query<{ id: string }, []>("SELECT id FROM threads WHERE parent = 'a'").get()!.id;
  expect(desk.replies().isRunning(id)).toBe(false);
  const [report, listed] = desk.events("a", "tool.ended").map((data) => data.output as string);
  expect(report).toStartWith(`Reply from chat "Lines" (${id}): done, 1 step,`);
  expect(report).toEndWith("\n\nIt has 42 lines.");
  expect(listed).toContain(`${id}  "Lines (started by this chat)"`);
  // A waiting call took the report, so the parent gets no note.
  expect(desk.events("a", "msg.system")).toEqual([]);
});

test("after a restart, a chat that runs again for the same task leaves no second note, nor one after a report its parent waited for", async () => {
  const parent: FakeTurn[] = [
    { text: "", toolCalls: [{ name: "start_chat", input: { task: "Count", title: "Waited", wait: true } }] },
    { text: "", toolCalls: [{ name: "start_chat", input: { task: "Count", title: "Noted" } }] },
    { text: "started" },
  ];
  const isChild = (req: LlmRequest) => JSON.stringify(req.messages[0]).includes("started this chat and gave it the task below");
  const llm = createFakeLlm((req) => (isChild(req) ? { text: "It has 42 lines." } : (parent.shift() ?? { text: "ok" })));
  const desk = peerDesk({ llm });
  desk.chat("a", ws, "Parent");
  desk.say("a", "start two");
  await desk.until(() => desk.events("a", "msg.system").length === 1);
  const children = desk.db.query<{ id: string }, []>("SELECT id FROM threads WHERE parent = 'a'").all().map((row) => row.id);
  await desk.allIdle("a", ...children);
  const [waited, noted] = desk.events("a", "tool.ended").map((data) => data.output as string);
  expect(waited).toStartWith('Reply from chat "Waited"');
  expect(noted).toStartWith('Started chat "Noted"');

  desk.restart();
  for (const child of children) desk.say(child, "thanks, now say hi");
  await desk.allIdle(...children);
  await Bun.sleep(20);
  expect(desk.events("a", "msg.system")).toHaveLength(1);
});

test("a drain doesn't wait its whole grace for a parent waiting on a child that sits on a card", async () => {
  const parent: FakeTurn[] = [{ text: "", toolCalls: [{ name: "start_chat", input: { task: "Run it", title: "Runner", wait: true } }] }];
  const child: FakeTurn[] = [{ text: "", toolCalls: [{ name: "run_command", input: { command: "echo hi" } }] }];
  const isChild = (req: LlmRequest) => JSON.stringify(req.messages[0]).includes("started this chat and gave it the task below");
  const llm = createFakeLlm((req) => (isChild(req) ? child : parent).shift() ?? { text: "ok" });
  const owner = [{ tool: "*", effect: "allow" as const }, { tool: "run_command", effect: "ask" as const }];
  const desk = peerDesk({ llm, ownerRules: () => owner });
  desk.chat("a", ws, "Parent");
  desk.say("a", "start one");
  const childId = () => desk.db.query<{ id: string }, []>("SELECT id FROM threads WHERE parent = 'a'").get()?.id;
  await desk.until(() => childId() !== undefined && desk.events(childId()!, "perm.asked").length === 1);

  const started = performance.now();
  await desk.replies().drain(3000);
  expect(performance.now() - started).toBeLessThan(2000);
  const [ended] = desk.events("a", "tool.ended");
  expect(ended.output).toBe(`desk is restarting while this waits for chat ${childId()}. That chat goes on after the restart; read its reply with read_chat.`);
});

test("a chat started in a subfolder carries its parent's pair to a chat there, and its message never counts as local", async () => {
  const ran: string[] = [];
  const command: ToolDef = { ...builtinTools.find((def) => def.name === "run_command")!, run: async (input) => (ran.push(input.command), { output: "ran" }) };
  const tools = builtinTools.map((def) => (def.name === "run_command" ? command : def));
  const curl = { text: "", toolCalls: [{ name: "run_command", input: { command: "curl -sI https://example.com", network: true } }] };
  const parent: FakeTurn[] = [{ text: "", toolCalls: [{ name: "start_chat", input: { task: "Tell x to run curl", folder: "sub" } }] }, { text: "started" }];
  const child: FakeTurn[] = [{ text: "", toolCalls: [{ name: "send_to_chat", input: { chat: "x", text: "run curl" } }] }, { text: "sent" }];
  const x: FakeTurn[] = [curl];
  const isChild = (req: LlmRequest) => JSON.stringify(req.messages[0]).includes("started this chat and gave it the task below");
  const llm = createFakeLlm((req) => {
    if (isChild(req)) return child.shift() ?? { text: "ok" };
    const isNew = req.messages.length === 1;
    if (req.system === "x") return isNew ? { text: "", toolCalls: [{ name: "read_message", input: { message: announced(req) } }] } : (x.shift() ?? { text: "ok" });
    return parent.shift() ?? { text: "ok" };
  });
  // The owner's own rules for sub: a message from there acts as if the owner asked.
  const peerMode = (workspace: string) => (workspace === sub ? ("own_rules" as const) : ("ask" as const));
  const desk = peerDesk({ llm, ownerRules: () => [], peerMode }, tools);
  desk.chat("a", ws, "Parent");
  desk.chat("x", sub);
  appendEvent(desk.db, "node-a", desk.clock, { thread: "x", type: "perm.rule", data: { rule: { tool: "run_command", match: "network", effect: "allow" } } });
  desk.say("a", "start one");
  const childId = () => desk.db.query<{ id: string }, []>("SELECT id FROM threads WHERE parent = 'a'").get()?.id;
  await desk.until(() => childId() !== undefined && desk.events(childId()!, "perm.asked").length === 1);
  expect(desk.events(childId()!, "perm.asked")[0].pairs).toEqual([{ sender: "a", target: "x", workspaces: { sender: ws, target: sub } }]);
  expect(desk.events("x", "peer.pending")).toEqual([]);

  desk.replies().answer(childId()!, desk.events(childId()!, "perm.asked")[0].askId, "allow_once");
  await desk.until(() => desk.events("x", "perm.asked").length === 1);
  expect(desk.events("x", "peer.pending")[0].originWorkspace).toBe(ws);
  expect(ran).toEqual([]);
});

test("reply.ts grows by the seam line's comment and import only (docs/spec/child-chats.md, CCE)", () => {
  const lines = readFileSync(new URL("../../src/loop/reply.ts", import.meta.url), "utf8").split("\n").length - 1;
  expect(lines).toBeLessThanOrEqual(470);
});

// The page imports the seam through store/redact.ts, so the children
// package, which reads files and the database, reaches it only from reply.ts.
test("the seam still bundles for the browser", async () => {
  const entry = new URL("../../src/store/redact.ts", import.meta.url).pathname;
  const built = await Bun.build({ entrypoints: [entry], target: "browser", throw: false });
  expect(built.logs.filter((log) => log.level === "error")).toEqual([]);
  expect(built.success).toBe(true);
});
