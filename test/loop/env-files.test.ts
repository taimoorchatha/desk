// The reply loop reads the owner's readEnvFiles switch from permissions.json
// as each tool call starts, and no tool the model calls can turn it on.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { config } from "../../src/config.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { createClock } from "../../src/node/clock.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { builtinTools, toApiTools } from "../../src/tools/registry.ts";

const allowAll = () => [{ tool: "*", effect: "allow" as const }];
const clock = createClock();
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-envloop-")));
const data = join(base, "data");
const ws = join(base, "ws");
const owner = join(data, "permissions.json");
const savedHome = config.home;
const OFF = '{"rules": []}\n';

beforeAll(() => {
  mkdirSync(data);
  mkdirSync(ws);
  writeFileSync(join(ws, ".env"), "KEY=SECRET\n");
  // The loop's default reader follows config.home, so it never sees the owner's own file.
  config.home = data;
});

afterAll(() => {
  config.home = savedHome;
  rmSync(base, { recursive: true, force: true });
});

beforeEach(() => writeFileSync(owner, OFF));

async function run(turns: FakeTurn[]) {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const thread = { title: "T", model: "m", effort: "medium", system: "s", workspace: ws, tools: toApiTools(builtinTools) };
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data: thread });
  const replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm: createFakeLlm(turns), bus: createBus(), maxTokens: 1000, ownerRules: allowAll });
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "go", clientId: "go" } });
  replies.start("t1");
  while (replies.isRunning("t1")) await Bun.sleep(1);
  return threadEvents(db, "t1").filter((event) => event.type === "tool.ended").map((event) => (event.data as { output: string }).output);
}

const readEnv = { text: "", toolCalls: [{ name: "read_file", input: { path: ".env" } }] };

test("read_file follows the owner's switch in permissions.json", async () => {
  expect((await run([readEnv, { text: "done" }]))[0]).toContain(".env is a .env file");
  writeFileSync(owner, JSON.stringify({ rules: [], readEnvFiles: { [ws]: true } }));
  expect((await run([readEnv, { text: "done" }]))[0]).toContain("KEY=SECRET");
});

test.skipIf(sandboxAvailable() === undefined)("no tool can turn the switch on", async () => {
  const on = JSON.stringify({ rules: [], readEnvFiles: { [ws]: true } });
  const attempts = [
    { name: "run_command", input: { command: `echo '${on}' > ${owner}` } },
    { name: "write_file", input: { path: owner, content: on } },
    { name: "edit_file", input: { path: owner, old_text: '"rules": []', new_text: on.slice(1, -1) } },
  ];
  const outputs = await run([{ text: "", toolCalls: attempts }, readEnv, { text: "done" }]);
  expect(readFileSync(owner, "utf8")).toBe(OFF);
  expect(outputs.at(-1)).toContain(".env is a .env file");
});

test("turning the switch off while the model streams applies to that step's calls", async () => {
  writeFileSync(owner, JSON.stringify({ rules: [], readEnvFiles: { [ws]: true } }));
  const turnedOff = Bun.sleep(50).then(() => writeFileSync(owner, OFF));
  const outputs = await run([{ ...readEnv, text: "reading", chunks: 1, delayMs: 300 }, { text: "done" }]);
  await turnedOff;
  expect(outputs[0]).toContain(".env is a .env file");
});
