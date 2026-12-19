// Stop {children: true} on the real reply loop, with a chat under this one
// whose tool ignores Stop, so stopping it takes the whole grace period.
import { afterEach, expect, test } from "bun:test";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import { builtinTools, toApiTools } from "../../src/tools/registry.ts";
import type { LlmRequest, ToolDef } from "../../src/types.ts";
import { tempFolders } from "../children/kit.ts";
import { type Core, startDesk } from "./server.ts";

const { ws } = tempFolders();
let desk: ReturnType<typeof startDesk>;
let replies: ReturnType<typeof createReplies>;
afterEach(() => desk.stop());

const sleeper = (name: string, ms: number): ToolDef => ({ name, description: name, inputSchema: { type: "object" }, parse: (input) => input, kind: "other", parallel: false, checkpoint: false, title: () => name, run: async () => (await Bun.sleep(ms), { output: "slept" }) });
const tools = [...builtinTools, sleeper("hang", 3000), sleeper("tick", 150)];

async function until(check: () => boolean) {
  for (let i = 0; i < 3000 && !check(); i++) await Bun.sleep(2);
  if (!check()) throw new Error("timed out waiting");
}
const toolCalls = (thread: string) => threadEvents(desk.db, thread).filter((e) => e.type === "tool.started").map((e) => (e.data as { name: string }).name);
const childrenOf = (thread: string) => desk.db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE parent = ? ORDER BY rowid").all(thread).map((row) => row.id);

// The parent starts a chat, ticks, starts another, ticks; each child hangs.
function model(req: LlmRequest): FakeTurn {
  const isChild = JSON.stringify(req.messages[0]).includes("started this chat and gave it the task below");
  if (isChild) return req.messages.length === 1 ? { text: "", toolCalls: [{ name: "hang", input: {} }] } : { text: "child done" };
  const turn = (req.messages.length + 1) / 2;
  if (turn === 1) return { text: "", toolCalls: [{ name: "start_chat", input: { task: "ONE", title: "one" } }] };
  if (turn === 2) return { text: "", toolCalls: [{ name: "tick", input: {} }] };
  if (turn === 3) return { text: "", toolCalls: [{ name: "start_chat", input: { task: "TWO", title: "two" } }] };
  if (turn === 4) return { text: "", toolCalls: [{ name: "tick", input: {} }] };
  return { text: "parent done" };
}

test("while a slow child stops, the parent is already stopped and starts no other chat", async () => {
  const llm = createFakeLlm(model);
  const ownerRules = () => [{ tool: "*", effect: "allow" as const }];
  desk = startDesk({
    replies: (core: Core) => (replies = createReplies({ ...core, node: "node-test", llm, maxTokens: 1000, tools, ownerRules, stopGraceMs: 800, limits: () => DEFAULT_LIMITS })),
  });
  const created = { title: "Parent", model: "fake", effort: "medium", system: "Parent.", workspace: ws, tools: toApiTools(tools) };
  appendEvent(desk.db, "node-test", desk.deps.clock, { thread: "p", type: "thread.created", data: created });
  await desk.api("/api/threads/p/messages", { text: "go", clientId: "c1" });
  await until(() => childrenOf("p").length === 1 && toolCalls(childrenOf("p")[0]!).length === 1);
  await until(() => toolCalls("p").length === 2);

  const res = await desk.api("/api/threads/p/stop", { children: true });
  expect(res.status).toBe(200);
  const kids = childrenOf("p");
  const stillRunning = kids.filter((id) => replies.isRunning(id));
  for (const id of stillRunning) await replies.stop(id);
  expect(toolCalls("p")).toEqual(["start_chat", "tick"]);
  expect(kids.length).toBe(1);
  expect(stillRunning).toEqual([]);
}, 20000);
