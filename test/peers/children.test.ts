// The reply loop's seam starts chats under a chat and reads them back
// (docs/spec/child-chats.md, CCE), end to end on the fake model.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { builtinTools } from "../../src/tools/registry.ts";
import type { ToolDef } from "../../src/types.ts";
import { tempFolders } from "../children/kit.ts";
import { peerDesk } from "./desk.ts";

const { ws } = tempFolders();
const base = builtinTools.find((def) => def.name === "read_file")!;
// Stand-ins for the tools, which only call the seam.
const startChat: ToolDef = { ...base, name: "start_chat", parse: (input) => input, parallel: false, run: (input, ctx) => ctx.threads!.startChat!(input, ctx) };
const readChat: ToolDef = { ...base, name: "read_chat", parse: (input) => input, run: (input, ctx) => ctx.threads!.readChat!(input, ctx) };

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
  const desk = peerDesk({ llm }, [...builtinTools, startChat, readChat]);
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
