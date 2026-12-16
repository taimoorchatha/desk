// What ends a YOLO chat nobody watches (its cap, a low disk), and a step with no snapshot.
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
import { YOLO_DEFAULTS } from "../../src/permissions/rules.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents, threadMode } from "../../src/store/events.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import type { ToolDef } from "../../src/types.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const GB = 1024 ** 3;
const savedHome = config.home;
const clock = createClock();
let db: Database;
let workspace: string;
let log: string[];
let replies: ReturnType<typeof createReplies>;

// Stand-ins named as the real tools, so YOLO's rows allow them; none spawns.
function tool(name: string, parallel: boolean): ToolDef {
  const run = async () => (log.push(`run ${name}`), { output: name });
  return { name, description: name, inputSchema: { type: "object" }, parse: (input) => input, kind: "other", parallel, title: () => name, run };
}
const tools = [tool("read_file", true), tool("write_file", false), tool("run_command", false)];
const call = (...names: string[]): FakeTurn => ({ text: "", toolCalls: names.map((name) => ({ name, input: {} })) });
const allowAll = () => [{ tool: "*", effect: "allow" as const }];

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "desk-yolo-cap-")));
  // A fake home: the disk check reads the free space on desk's data folder.
  config.home = realpathSync(mkdtempSync(join(tmpdir(), "desk-yolo-cap-home-")));
  log = [];
});
afterEach(() => void (config.home = savedHome));

const append = (type: string, data: unknown) => appendEvent(db, "node-a", clock, { thread: "t1", type, data });
const events = (type: string) => threadEvents(db, "t1").filter((event) => event.type === type);
const dataOf = (type: string): any[] => events(type).map((event) => event.data);
const idle = async () => {
  while (replies.isRunning("t1")) await Bun.sleep(1);
};
function say(text: string) {
  append("msg.user", { text, clientId: text });
  replies.start("t1");
}

// A chat in YOLO with a cap of `capTokens`, on a disk with room unless
// `extra` says otherwise. Each fake step counts 10 tokens.
function start(turns: FakeTurn[], capTokens: number | undefined, extra: Partial<ReplyDeps> = {}) {
  append("thread.created", { title: "T", model: "m", effort: "medium", system: "s", workspace, tools: toApiTools(tools) });
  if (capTokens !== undefined) append("perm.mode_changed", { mode: "yolo", by: "owner", capTokens });
  const checkpoint = async () => "commit-1";
  const deps: ReplyDeps = { db, node: "node-a", clock, llm: createFakeLlm(turns), bus: createBus(), maxTokens: 1000, tools, checkpoint, freeBytes: () => 50 * GB, ...extra };
  replies = createReplies(deps);
  say("go");
  return deps;
}

test("at the cap the execution ends with the reason, YOLO goes off with it, and nothing more starts until the owner writes", async () => {
  start([call("read_file"), call("read_file"), call("read_file"), { text: "in default now" }], 20);
  await idle();
  const error = "YOLO's spending cap was reached (20 of 20 tokens), so YOLO is off. Send a message to go on.";
  expect(dataOf("execution.ended")).toEqual([{ executionId: expect.any(String), outcome: "done", error }]);
  expect(dataOf("perm.mode_changed").at(-1)).toEqual({ mode: "default", by: "cap" });
  // Written together: nothing can land between YOLO going off and the end.
  expect(events("execution.ended")[0]!.cursor).toBe(events("perm.mode_changed").at(-1)!.cursor + 1);
  expect(threadMode(db, "t1")).toMatchObject({ mode: "default", spent: 20 });
  // The step that reached the cap still ran its calls; no third step began.
  expect(log).toEqual(["run read_file", "run read_file"]);
  expect(dataOf("msg.assistant")).toHaveLength(2);

  say("go on");
  await idle();
  expect(dataOf("execution.ended")).toHaveLength(2);
  expect(dataOf("perm.mode_changed")).toHaveLength(2);
});

test("a reply whose last step reaches the cap ends cleanly, with YOLO off", async () => {
  start([{ text: "hi" }], 5);
  await idle();
  expect(dataOf("execution.ended")).toEqual([{ executionId: expect.any(String), outcome: "done" }]);
  expect(dataOf("perm.mode_changed").at(-1)).toEqual({ mode: "default", by: "cap" });
});

test("a low disk under the chat's folder or desk's data turns YOLO off", async () => {
  const error = "YOLO is off: less than 2 GB is free on the disk. Send a message to go on.";
  for (const low of ["workspace", "home"]) {
    db = openDb(":memory:");
    migrate(db, coreMigrations);
    log = [];
    const lowFolder = low === "workspace" ? workspace : config.home;
    // The first step fills the disk: there was room when the reply began.
    const freeBytes = (folder: string) => (folder === lowFolder && log.length > 0 ? 1 * GB : 50 * GB);
    start([call("read_file"), { text: "never asked" }], 1_000_000, { freeBytes });
    await idle();
    expect(dataOf("execution.ended")).toMatchObject([{ outcome: "done", error }]);
    expect(dataOf("perm.mode_changed").at(-1)).toEqual({ mode: "default", by: "disk" });
    expect(dataOf("msg.assistant")).toHaveLength(1);
  }
});

const capError = "YOLO's spending cap was reached (10 of 10 tokens), so YOLO is off. Send a message to go on.";

test("a drain during the step that reaches the cap: the next desk turns YOLO off and asks the model nothing", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const slow: ToolDef = { ...tool("write_file", false), run: async () => (await gate, { output: "w" }) };
  const turns = [call("write_file"), call("run_command"), { text: "never asked" }];
  const deps = start(turns, 10, { tools: [slow, tools[2]!], ownerRules: allowAll });
  while (dataOf("tool.started").length < 1) await Bun.sleep(1);
  const drained = replies.drain(2000);
  release();
  await drained;
  // The drain leaves the execution open, and with it YOLO on at its cap.
  expect(dataOf("execution.ended")).toEqual([]);
  expect(threadMode(db, "t1")).toMatchObject({ mode: "yolo", cap: 10, spent: 10 });

  replies = createReplies(deps);
  replies.resume();
  await idle();
  expect(dataOf("execution.ended")).toMatchObject([{ outcome: "cut" }, { outcome: "done", error: capError }]);
  expect(dataOf("perm.mode_changed").at(-1)).toEqual({ mode: "default", by: "cap" });
  expect(dataOf("msg.assistant")).toHaveLength(1);
  expect(log).toEqual([]);
});

test("a step that fails at the cap: the next reply turns YOLO off before any step", async () => {
  let isBroken = true;
  const ownerRules = () => {
    if (isBroken) throw new Error("permissions.json is not a valid rules file");
    return allowAll();
  };
  start([call("write_file"), call("run_command"), { text: "never asked" }], 10, { ownerRules });
  await idle();
  expect(dataOf("execution.ended")).toMatchObject([{ outcome: "failed" }]);
  expect(threadMode(db, "t1")).toMatchObject({ mode: "yolo", spent: 10 });

  isBroken = false;
  say("go on");
  await idle();
  expect(dataOf("execution.ended").at(-1)).toMatchObject({ outcome: "done", error: capError });
  expect(dataOf("perm.mode_changed").at(-1)).toEqual({ mode: "default", by: "cap" });
  expect(dataOf("msg.assistant")).toHaveLength(1);
  expect(log).toEqual([]);
});

test("under the cap with room on the disk nothing changes, and a chat not in YOLO is never checked", async () => {
  // The real disk, with the owner's floor at zero so any machine passes.
  start([call("write_file"), { text: "done" }], 1_000_000, { freeBytes: undefined, yoloSetting: () => ({ ...YOLO_DEFAULTS, minFreeGB: 0 }) });
  await idle();
  expect(dataOf("execution.ended")).toEqual([{ executionId: expect.any(String), outcome: "done" }]);
  expect(dataOf("perm.mode_changed")).toHaveLength(1);
  expect(dataOf("perm.asked")).toEqual([]);

  db = openDb(":memory:");
  migrate(db, coreMigrations);
  start([call("read_file"), { text: "done" }], undefined, { ownerRules: allowAll, freeBytes: () => 0 });
  await idle();
  expect(dataOf("execution.ended")).toEqual([{ executionId: expect.any(String), outcome: "done" }]);
  expect(dataOf("perm.mode_changed")).toEqual([]);
});

const noSnapshot = () => Promise.reject(new Error("no git"));
const asked = async (count: number) => {
  while (dataOf("perm.asked").length < count) await Bun.sleep(1);
  return dataOf("perm.asked")[count - 1];
};

test.skipIf(skipWithoutSandbox(sandboxAvailable() !== undefined))("under YOLO a step with no snapshot asks before a write and a command, once each, while reads run", async () => {
  start([call("read_file", "write_file", "run_command"), { text: "done" }], 1_000_000, { checkpoint: noSnapshot });
  const reason = "desk couldn't snapshot the folder before this step, so it couldn't be rewound.";
  const write = await asked(1);
  expect(write).toMatchObject({ tool: "write_file", reason, once: true, asks: [] });
  expect(log).toEqual(["run read_file"]);
  expect(replies.answer("t1", write.askId, "allow_always")).toBe("once");
  replies.answer("t1", write.askId, "allow_once");
  const command = await asked(2);
  expect(command).toMatchObject({ tool: "run_command", reason, once: true });
  replies.answer("t1", command.askId, "deny");
  await idle();
  expect(log).toEqual(["run read_file", "run write_file"]);
});

test.skipIf(skipWithoutSandbox(sandboxAvailable() !== undefined))("with no snapshot, a call that asks for another reason still names the snapshot and is allowed once only", async () => {
  const command = (input: object): FakeTurn => ({ text: "", toolCalls: [{ name: "run_command", input }] });
  const yoloSetting = () => ({ ...YOLO_DEFAULTS, alwaysAsk: [{ tool: "run_command", match: "git push*" }] });
  const turns = [command({ command: "curl x && rm -rf data", network: true }), command({ command: "git push" }), { text: "done" }];
  start(turns, 1_000_000, { checkpoint: noSnapshot, yoloSetting });
  const reason = "desk couldn't snapshot the folder before this step, so it couldn't be rewound.";
  const network = await asked(1);
  expect(network).toMatchObject({ reason: `${reason} The command asks for network access.`, once: true, asks: ["network"] });
  expect(replies.answer("t1", network.askId, "allow_always")).toBe("once");
  expect(replies.answer("t1", network.askId, "allow_once")).toBe("answered");
  // A row of the owner's yolo.alwaysAsk.
  const push = await asked(2);
  expect(push).toMatchObject({ reason, once: true });
  replies.answer("t1", push.askId, "deny");
  await idle();
  expect(log).toEqual(["run run_command"]);
  expect(dataOf("perm.rule")).toEqual([]);
});

test("the same step in a chat that asks as usual still runs, as before", async () => {
  start([call("read_file", "write_file", "run_command"), { text: "done" }], undefined, { checkpoint: noSnapshot, ownerRules: allowAll });
  await idle();
  expect(log).toEqual(["run read_file", "run write_file", "run run_command"]);
  expect(dataOf("perm.asked")).toEqual([]);
});
