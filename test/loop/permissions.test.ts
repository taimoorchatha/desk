// Asking the owner before a call, end to end on the reply loop and the fake model.
import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import type { PermissionRule, ToolDef } from "../../src/types.ts";

const clock = createClock();
let db: Database;
let ran: string[];

// Stands in for run_command, so nothing is spawned.
const command: ToolDef = {
  name: "run_command",
  description: "run",
  inputSchema: { type: "object" },
  parse: (input) => input,
  kind: "execute",
  parallel: false,
  title: () => "run",
  run: async (input) => {
    ran.push(input.command);
    return { output: "ran" };
  },
};
const netCall = (cmd: string): FakeTurn => ({ text: "", toolCalls: [{ name: "run_command", input: { command: cmd, network: true } }] });

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  ran = [];
});

function setup(turns: FakeTurn[], ownerRules: PermissionRule[] = [], thread = true) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "desk-perm-")));
  const data = { title: "T", model: "m", effort: "medium", system: "s", workspace, tools: toApiTools([command]) };
  if (thread) appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data });
  const llm = createFakeLlm(turns);
  return createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools: [command], ownerRules: () => ownerRules });
}

function send(replies: ReturnType<typeof setup>, text: string) {
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text, clientId: text } });
  replies.start("t1");
}

const dataOf = (type: string): any[] => threadEvents(db, "t1").filter((event) => event.type === type).map((event) => event.data);

async function until(check: () => boolean) {
  while (!check()) await Bun.sleep(1);
}
const asked = async (count: number) => {
  await until(() => dataOf("perm.asked").length >= count);
  return dataOf("perm.asked")[count - 1];
};
const idle = (replies: ReturnType<typeof setup>) => until(() => !replies.isRunning("t1"));

test("a network command waits for the owner, and allow once runs it without adding a rule", async () => {
  const replies = setup([netCall("curl a"), { text: "done" }]);
  send(replies, "go");
  const ask = await asked(1);
  expect(ask).toMatchObject({ tool: "run_command", summary: "curl a", asks: ["network"], reason: "The command asks for network access." });
  expect(ran).toEqual([]);

  expect(replies.answer("t1", ask.askId, "allow_once")).toBe("answered");
  await idle(replies);
  expect(ran).toEqual(["curl a"]);
  expect(dataOf("perm.answered")).toEqual([{ askId: ask.askId, decision: "allow_once" }]);
  expect(dataOf("perm.rule")).toEqual([]);
  expect(replies.answer("t1", ask.askId, "deny")).toBe("closed");
  expect(replies.answer("t1", "no-such-ask", "deny")).toBe("unknown");
});

test("allow always adds the thread's rule, so the next network command runs without asking", async () => {
  const replies = setup([netCall("curl a"), netCall("curl b"), { text: "done" }]);
  send(replies, "go");
  replies.answer("t1", (await asked(1)).askId, "allow_always");
  await idle(replies);
  expect(ran).toEqual(["curl a", "curl b"]);
  expect(dataOf("perm.asked")).toHaveLength(1);
  expect(dataOf("perm.rule")).toEqual([{ rule: { tool: "run_command", match: "network", effect: "allow" } }]);
});

test("deny ends the call with an error the model reads, and the reply goes on", async () => {
  const replies = setup([netCall("curl a"), { text: "ok, I won't" }]);
  send(replies, "go");
  replies.answer("t1", (await asked(1)).askId, "deny");
  await idle(replies);
  expect(ran).toEqual([]);
  expect(dataOf("tool.ended")).toMatchObject([{ status: "error", output: "The owner denied this." }]);
  expect(dataOf("execution.ended")).toMatchObject([{ outcome: "done" }]);
});

test("a deny rule in the owner's file refuses the call without asking", async () => {
  const replies = setup([netCall("curl a"), { text: "ok" }], [{ tool: "run_command", match: "network", effect: "deny" }]);
  send(replies, "go");
  await idle(replies);
  expect(dataOf("perm.asked")).toEqual([]);
  expect(dataOf("tool.ended")).toMatchObject([{ status: "error", output: "A permission rule refused this." }]);
});

test("an owner deny on a command holds with network on, and always allows each resource it asked for", async () => {
  const owner: PermissionRule[] = [{ tool: "run_command", match: "rm *", effect: "ask" }, { tool: "run_command", match: "rm -rf*", effect: "deny" }];
  const replies = setup([netCall("rm a"), netCall("rm -rf /"), netCall("rm a"), { text: "ok" }], owner);
  send(replies, "go");
  const ask = await asked(1);
  expect(ask).toMatchObject({ summary: "rm a", asks: ["rm a", "network"] });
  replies.answer("t1", ask.askId, "allow_always");
  await idle(replies);
  expect(dataOf("perm.rule").map((data) => data.rule.match)).toEqual(["rm a", "network"]);
  expect(dataOf("perm.asked")).toHaveLength(1);
  expect(ran).toEqual(["rm a", "rm a"]);
  expect(dataOf("tool.ended")[1]).toMatchObject({ status: "error", output: "A permission rule refused this." });
});

test("Stop while asking writes cancelled with the aborted call, and a late answer is refused", async () => {
  const replies = setup([netCall("curl a")]);
  send(replies, "go");
  const ask = await asked(1);
  expect(await replies.stop("t1")).toBe(true);

  expect(dataOf("perm.answered")).toEqual([{ askId: ask.askId, decision: "cancelled" }]);
  expect(dataOf("tool.ended")).toMatchObject([{ status: "aborted", output: "Stopped by the user before this finished." }]);
  expect(dataOf("execution.ended")).toMatchObject([{ outcome: "stopped" }]);
  expect(replies.answer("t1", ask.askId, "allow_once")).toBe("closed");
  expect(ran).toEqual([]);
});

test("a restart while asking writes cancelled and never runs the call", async () => {
  send(setup([netCall("curl a")]), "go");
  const ask = await asked(1);
  const restarted = setup([{ text: "after restart" }], [], false);
  restarted.resume();
  await idle(restarted);
  expect(dataOf("perm.answered")).toEqual([{ askId: ask.askId, decision: "cancelled" }]);
  expect(dataOf("tool.ended")).toMatchObject([{ status: "aborted" }]);
  expect(restarted.answer("t1", ask.askId, "allow_once")).toBe("closed");
  expect(ran).toEqual([]);
});
