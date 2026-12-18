// Under YOLO each step lists what its checkpoint doesn't keep, and the risk
// check asks before a call that would change it (docs/spec/yolo.md).
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { snapshot, unrecordedPaths } from "../../src/checkpoints/git.ts";
import { config } from "../../src/config.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies, type ReplyDeps } from "../../src/loop/reply.ts";
import { createClock } from "../../src/node/clock.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import type { ToolDef } from "../../src/types.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

// A temp folder stands in for HOME, so desk's own snapshot keeps its shadow repos there.
const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "desk-yolo-unrecorded-home-")));
const saved = { home: process.env.HOME, deskHome: config.home };
beforeAll(() => {
  process.env.HOME = fakeHome;
  config.home = join(fakeHome, ".desk");
});
afterAll(() => {
  process.env.HOME = saved.home;
  config.home = saved.deskHome;
  rmSync(fakeHome, { recursive: true, force: true });
});

const clock = createClock();
let db: Database;
let log: string[];
let replies: ReturnType<typeof createReplies>;
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  log = [];
});

// A stand-in named as the real tool, so YOLO's rows allow it; it spawns nothing.
const runCommand: ToolDef = {
  name: "run_command", description: "run", inputSchema: { type: "object" }, parse: (input) => input, kind: "other", parallel: false,
  title: () => "run", run: async (input) => (log.push((input as { command: string }).command), { output: "ok" }),
};
const command = (line: string): FakeTurn => ({ text: "", toolCalls: [{ name: "run_command", input: { command: line } }] });
const append = (type: string, data: unknown) => appendEvent(db, "node-a", clock, { thread: "t1", type, data });
const dataOf = (type: string): any[] => threadEvents(db, "t1").filter((event) => event.type === type).map((event) => event.data);
async function asked(count: number) {
  while (dataOf("perm.asked").length < count) await Bun.sleep(1);
  return dataOf("perm.asked")[count - 1];
}
async function idle() {
  while (replies.isRunning("t1")) await Bun.sleep(1);
}

// A workspace whose data/ is a nested repo, which checkpoints don't keep (a
// workspace .gitignore no longer decides that: A1-11), and whose dist/ is a
// folder desk skips by name. The bare minimum git needs to call data/ a repo.
function workspace(): string {
  const ws = realpathSync(mkdtempSync(join(fakeHome, "ws-")));
  for (const folder of ["data/.git/objects", "data/.git/refs", "dist"]) mkdirSync(join(ws, folder), { recursive: true });
  writeFileSync(join(ws, "data", ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(ws, "data", "db.sqlite"), "rows");
  writeFileSync(join(ws, "dist", "app.js"), "built");
  return ws;
}

function start(turns: FakeTurn[], extra: Partial<ReplyDeps>, mode: "yolo" | "default" = "yolo") {
  append("thread.created", { title: "T", model: "m", effort: "medium", system: "s", workspace: workspace(), tools: toApiTools([runCommand]) });
  if (mode === "yolo") append("perm.mode_changed", { mode, by: "owner", capTokens: 1_000_000 });
  const deps: ReplyDeps = { db, node: "node-a", clock, llm: createFakeLlm(turns), bus: createBus(), maxTokens: 1000, tools: [runCommand], freeBytes: () => 1024 ** 4, ...extra };
  replies = createReplies(deps);
  append("msg.user", { text: "go", clientId: "go" });
  replies.start("t1");
}

const NOT_KEPT = "YOLO's risk check: changes `data`, which checkpoints don't keep (a nested repo, .git, .env files, or a folder desk skips such as node_modules, build or dist), so rewind can't bring it back.";
const hasSandbox = sandboxAvailable() !== undefined;
const gitDeps = { storeRoot: join(fakeHome, "store") };

// A1-11: dist/ is skipped by name, so a file put there is in no checkpoint.
test.skipIf(skipWithoutSandbox(hasSandbox))("a change inside a nested repo or a skipped folder asks", async () => {
  const deps = { checkpoint: (ws: string) => snapshot(ws, gitDeps), unrecorded: (ws: string) => unrecordedPaths(ws, gitDeps) };
  start([command("rm -rf dist"), command("cd data && rm db.sqlite"), { text: "done" }], deps);
  const skipped = await asked(1);
  expect(skipped.reason).toStartWith("YOLO's risk check: changes `dist`, which checkpoints don't keep");
  replies.answer("t1", skipped.askId, "deny");
  const card = await asked(2);
  expect(card).toMatchObject({ summary: "cd data && rm db.sqlite", asks: ["cd data && rm db.sqlite"] });
  expect(card.reason).toStartWith("YOLO's risk check: changes `db.sqlite`, which checkpoints don't keep");
  expect(log).toEqual([]);
  replies.answer("t1", card.askId, "deny");
  await idle();
});

test.skipIf(skipWithoutSandbox(hasSandbox))("desk's own snapshot lists what it doesn't keep with no list given", async () => {
  start([command("rm -rf data"), { text: "done" }], { checkpoint: snapshot });
  const card = await asked(1);
  expect(card.reason).toBe(NOT_KEPT);
  replies.answer("t1", card.askId, "deny");
  await idle();
});

test.skipIf(skipWithoutSandbox(hasSandbox))("the list is made only in YOLO, once per step that may change files", async () => {
  let listed = 0;
  const unrecorded = async () => (listed++, [".git", "data"]);
  start([command("rm -rf data"), { text: "done" }], { checkpoint: async () => "commit-1", unrecorded, ownerRules: () => [{ tool: "*", effect: "allow" }] }, "default");
  await idle();
  expect([listed, log]).toEqual([0, ["rm -rf data"]]);

  db = openDb(":memory:");
  migrate(db, coreMigrations);
  start([command("rm -rf data"), { text: "done" }], { checkpoint: async () => "commit-1", unrecorded });
  const card = await asked(1);
  expect([listed, card.reason]).toEqual([1, NOT_KEPT]);
  replies.answer("t1", card.askId, "deny");
  await idle();
});

// The owner asks before every command, then turns YOLO on while the step's
// first card waits: the step's next call is checked under YOLO.
test.skipIf(skipWithoutSandbox(hasSandbox))("YOLO turned on mid-step lists then, so the step's later calls are still checked", async () => {
  let listed = 0;
  const unrecorded = async () => (listed++, [".git", "data"]);
  const twoCalls: FakeTurn = { text: "", toolCalls: [{ name: "run_command", input: { command: "make" } }, { name: "run_command", input: { command: "rm -rf data" } }] };
  start([twoCalls, { text: "done" }], { checkpoint: async () => "commit-1", unrecorded, ownerRules: () => [{ tool: "run_command", effect: "ask" }] }, "default");
  const first = await asked(1);
  append("perm.mode_changed", { mode: "yolo", by: "owner", capTokens: 1_000_000 });
  replies.answer("t1", first.askId, "allow_once");
  // Until the second card, or the end of a reply that ran it unasked.
  while (dataOf("perm.asked").length < 2 && replies.isRunning("t1")) await Bun.sleep(1);
  const second = dataOf("perm.asked")[1];
  expect([second?.summary, second?.reason, listed, log]).toEqual(["rm -rf data", NOT_KEPT, 1, ["make"]]);
  replies.answer("t1", second.askId, "deny");
  await idle();
});

test.skipIf(skipWithoutSandbox(hasSandbox))("a list that can't be made asks before every change the risk check would look at", async () => {
  const unrecorded = () => Promise.reject(new Error("git broke"));
  start([command("mv a b"), { text: "done" }], { checkpoint: async () => "commit-1", unrecorded });
  const card = await asked(1);
  expect(card.reason).toBe("YOLO's risk check: too many unrecorded files to check.");
  replies.answer("t1", card.askId, "deny");
  await idle();
});
