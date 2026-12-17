// The reply loop reads the chat's folder before every step: a move made
// between two steps decides where the next one's tools work, what the model
// is taken to have seen, which "Always" answers apply and what a checkpoint is of.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies, type ReplyDeps } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { createClock } from "../../src/node/clock.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { builtinTools, toApiTools } from "../../src/tools/registry.ts";
import type { PermissionRule, ToolDef } from "../../src/types.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-wsctx-")));
const savedHome = process.env.HOME;
const clock = createClock();
const thread = `t-wsctx-${process.pid}`;
let db: Database;
let proj: string;
let replies: ReturnType<typeof createReplies>;
let requests: number;

beforeAll(() => {
  mkdirSync(join(base, "home"));
  process.env.HOME = join(base, "home");
});
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
  rmSync(join(tmpdir(), `desk-${thread}`), { recursive: true, force: true });
});
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  proj = mkdtempSync(join(base, "proj-"));
  mkdirSync(join(proj, "src"));
  writeFileSync(join(proj, "src", "x.ts"), "a\n");
});

// Test tools that change where the chat works, as a move or a swap between two steps would.
function between(name: string, run: ToolDef["run"]): ToolDef {
  return { name, description: name, inputSchema: { type: "object" }, parse: (input) => input, kind: "other", parallel: false, checkpoint: false, title: () => name, run };
}
const moveTool = between("move", async (input, ctx) => {
  appendEvent(db, "node-a", clock, { thread, type: "thread.workspace_changed", data: { workspace: input.to, previous: ctx.workspace, by: "owner" } });
  return { output: "moved" };
});
const swapTool = between("swap", async (_input, ctx) => {
  renameSync(ctx.workspace, `${ctx.workspace}.old`);
  symlinkSync(join(base, "home"), ctx.workspace);
  return { output: "swapped" };
});
const tools = [...builtinTools, moveTool, swapTool];
const call = (name: string, input: object = {}): FakeTurn => ({ text: "", toolCalls: [{ name, input }] });

async function run(turns: FakeTurn[], ownerRules: PermissionRule[] = [{ tool: "*", effect: "allow" }], extra: Partial<ReplyDeps> = {}, defs = tools) {
  requests = 0;
  const llm = createFakeLlm(() => (requests++, turns.shift() ?? { text: "done" }));
  const data = { title: "T", model: "m", effort: "medium", system: "s", workspace: proj, tools: toApiTools(defs) };
  appendEvent(db, "node-a", clock, { thread, type: "thread.created", data });
  replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools: defs, ownerRules: () => ownerRules, ...extra });
  appendEvent(db, "node-a", clock, { thread, type: "msg.user", data: { text: "go", clientId: "go" } });
  replies.start(thread);
}
const dataOf = (type: string): any[] => threadEvents(db, thread).filter((event) => event.type === type).map((event) => event.data);
async function until(check: () => boolean) {
  for (let i = 0; i < 5000 && !check(); i++) await Bun.sleep(2);
  expect(check()).toBe(true);
}
const idle = () => until(() => !replies.isRunning(thread));

test.skipIf(skipWithoutSandbox(sandboxAvailable() !== undefined))("after a move, the next step's command runs in the new folder and can't write the old one", async () => {
  const src = join(proj, "src");
  await run([call("move", { to: src }), call("run_command", { command: `pwd; touch made-here; touch ${proj}/made-in-old` })]);
  await idle();
  expect(dataOf("tool.ended")[1].output).toContain(`stdout:\n${src}\n`);
  expect(existsSync(join(src, "made-here"))).toBe(true);
  expect(existsSync(join(proj, "made-in-old"))).toBe(false);
});

test("a folder swapped for a link between two steps ends the reply before the model is asked again", async () => {
  const snapshots: string[] = [];
  const checkpoint = async (folder: string) => (snapshots.push(folder), "commit");
  await run([call("swap"), call("write_file", { path: ".zshrc", content: "x" })], undefined, { checkpoint });
  await idle();
  const error = `This chat's folder ${proj} is now a link to ${join(base, "home")}; desk won't follow it. Move the chat to a folder to go on.`;
  expect(dataOf("execution.ended")).toEqual([{ executionId: expect.any(String), outcome: "failed", error }]);
  expect(requests).toBe(1);
  expect(snapshots).toEqual([]);
  expect(dataOf("tool.started")).toHaveLength(1);
  expect(existsSync(join(base, "home", ".zshrc"))).toBe(false);
});

test("a file read before a move must be read again before it is edited, and each checkpoint names its folder", async () => {
  const src = join(proj, "src");
  const edit = (path: string, from: string, to: string) => call("edit_file", { path, old_text: from, new_text: to });
  const checkpoint = async (folder: string) => `commit of ${folder}`;
  const turns = [call("read_file", { path: "src/x.ts" }), edit("src/x.ts", "a", "b"), call("move", { to: src }), edit("x.ts", "b", "c"), call("read_file", { path: "x.ts" }), edit("x.ts", "b", "c")];
  await run(turns, undefined, { checkpoint });
  await idle();
  const results = dataOf("tool.ended").map((result) => result.status);
  expect(results).toEqual(["completed", "completed", "completed", "error", "completed", "completed"]);
  // The same file, which the model knew as src/x.ts: its old path means another file now.
  expect(dataOf("tool.ended")[3].output).toBe("x.ts: read it first, it changed since you saw it");
  expect(readFileSync(join(src, "x.ts"), "utf8")).toBe("c\n");
  expect(dataOf("checkpoint.created").map(({ step, workspace, commit }) => [step, workspace, commit])).toEqual([
    [2, proj, `commit of ${proj}`],
    [4, src, `commit of ${src}`],
    [6, src, `commit of ${src}`],
  ]);
});

test("an Always answer for the network, given in the old folder, asks again after a move", async () => {
  const ran: string[] = [];
  const command: ToolDef = { ...builtinTools.find((def) => def.name === "run_command")!, run: async (input) => (ran.push(input.command), { output: "ran" }) };
  const curl = call("run_command", { command: "curl -sI https://example.com", network: true });
  await run([curl, call("move", { to: join(proj, "src") }), curl], [{ tool: "move", effect: "allow" }], {}, [command, moveTool]);
  await until(() => dataOf("perm.asked").length === 1);
  expect(replies.answer(thread, dataOf("perm.asked")[0].askId, "allow_always")).toBe("answered");
  // The rule runs the same command unasked in the old folder; the move ends that.
  await until(() => dataOf("perm.asked").length === 2);
  expect(dataOf("perm.rule")).toHaveLength(1);
  expect(ran).toEqual(["curl -sI https://example.com"]);
  replies.answer(thread, dataOf("perm.asked")[1].askId, "deny");
  await idle();
});
