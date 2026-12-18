// The card a YOLO chat shows when the risk check flags a command.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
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

const savedHome = config.home;
const clock = createClock();
let db: Database;
let log: string[];
let replies: ReturnType<typeof createReplies>;

// A stand-in named as the real tool, so YOLO's rows allow it; it spawns nothing.
const runCommand: ToolDef = {
  name: "run_command", description: "run", inputSchema: { type: "object" }, parse: (input) => input, kind: "other", parallel: false,
  title: () => "run", run: async (input) => (log.push((input as { command: string }).command), { output: "ok" }),
};
const command = (line: string): FakeTurn => ({ text: "", toolCalls: [{ name: "run_command", input: { command: line } }] });

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  config.home = realpathSync(mkdtempSync(join(tmpdir(), "desk-yolo-risk-home-")));
  log = [];
});
afterEach(() => void (config.home = savedHome));

const append = (type: string, data: unknown) => appendEvent(db, "node-a", clock, { thread: "t1", type, data });
const dataOf = (type: string): any[] => threadEvents(db, "t1").filter((event) => event.type === type).map((event) => event.data);
async function asked(count: number) {
  while (dataOf("perm.asked").length < count) await Bun.sleep(1);
  return dataOf("perm.asked")[count - 1];
}

function start(turns: FakeTurn[], checkpoint: ReplyDeps["checkpoint"]) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "desk-yolo-risk-")));
  append("thread.created", { title: "T", model: "m", effort: "medium", system: "s", workspace, tools: toApiTools([runCommand]) });
  append("perm.mode_changed", { mode: "yolo", by: "owner", capTokens: 1_000_000 });
  const deps: ReplyDeps = { db, node: "node-a", clock, llm: createFakeLlm(turns), bus: createBus(), maxTokens: 1000, tools: [runCommand], checkpoint, freeBytes: () => 1024 ** 4 };
  replies = createReplies(deps);
  append("msg.user", { text: "go", clientId: "go" });
  replies.start("t1");
}

const wideDelete = (path: string) => `YOLO's risk check: deletes \`${path}\`, a path desk can't pin down; checkpoints don't keep nested repos, .git, .env files or folders desk skips such as node_modules, build or dist.`;
const hasSandbox = sandboxAvailable() !== undefined;

test.skipIf(skipWithoutSandbox(hasSandbox))("a flagged command shows the check's reason, and always allows that exact line from then on", async () => {
  start([command("rm -rf ~"), command("rm -rf ~"), command("rm -rf ~/x"), { text: "done" }], async () => "commit-1");
  const first = await asked(1);
  expect(first).toMatchObject({ tool: "run_command", reason: wideDelete("~"), summary: "rm -rf ~", asks: ["rm -rf ~"] });
  expect(first.once).toBeUndefined();
  replies.answer("t1", first.askId, "allow_always");
  const third = await asked(2);
  expect(third).toMatchObject({ reason: wideDelete("~/x"), asks: ["rm -rf ~/x"] });
  expect(log).toEqual(["rm -rf ~", "rm -rf ~"]);
  replies.answer("t1", third.askId, "deny");
});

test.skipIf(skipWithoutSandbox(hasSandbox))("with no snapshot, a flagged command names both, and is allowed once only", async () => {
  start([command("rm -rf ~"), { text: "done" }], () => Promise.reject(new Error("no git")));
  const card = await asked(1);
  expect(card).toMatchObject({ reason: `desk couldn't snapshot the folder before this step, so it couldn't be rewound. ${wideDelete("~")}`, once: true });
  replies.answer("t1", card.askId, "deny");
});
