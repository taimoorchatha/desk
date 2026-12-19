// DESK_AGENT_FAKE: the fake agent a dev desk offers for the golden paths, run
// end to end through the real reply loop, inside the sandbox, from a checkout
// that sits in the sandbox's hidden home like the owner's does.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { builtinAgents } from "../../src/agents/index.ts";
import { AGENT_NAMES } from "../../src/agents/names.ts";
import { createBus } from "../../src/bus.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { createClock } from "../../src/node/clock.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { sandboxAvailable, threadTempDir } from "../../src/sandbox/index.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const script = join(import.meta.dir, "scripts", "hello.json");
const devEnv = { DESK_DEV: "1", DESK_AGENT_FAKE: script };
const noSettings = join(tmpdir(), "desk-no-such-settings.json");
const names = (env: Record<string, string>, fakeModel = true) => builtinAgents({ file: noSettings, fakeModel, env }).map((agent) => agent.profile.name);

test("only a dev desk given a script lists the fake agent, on even on the fake model", () => {
  expect(names(devEnv)).toEqual(["Kiro", "Codex", "Claude Agent", "Fake agent"]);
  expect(names({ DESK_AGENT_FAKE: script })).toEqual(["Kiro", "Codex", "Claude Agent"]);
  expect(names({ DESK_DEV: "1", DESK_AGENT_FAKE: join(dirname(script), "missing.json") })).toEqual(["Kiro", "Codex", "Claude Agent"]);
  const fake = builtinAgents({ file: noSettings, fakeModel: true, env: devEnv }).at(-1)!;
  expect(fake.state()).toMatchObject({ on: true, found: { program: process.execPath } });
});

test("AGENT_NAMES names every agent by its profile's id, and nothing else", () => {
  const profiles = builtinAgents({ file: noSettings, env: devEnv }).map((agent) => [agent.profile.id, agent.profile.name]);
  expect(Object.fromEntries(profiles)).toEqual(AGENT_NAMES);
});

const checkout = join(import.meta.dir, "..", "..");
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-fake-dev-")));
const workspace = join(base, "ws");
const savedHome = process.env.HOME;
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);

beforeAll(() => {
  mkdirSync(workspace, { recursive: true });
  // The checkout in home, which the sandbox hides but for what an agent may read.
  process.env.HOME = dirname(realpathSync(checkout));
});
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});

test.skipIf(noSandbox)("a chat on the fake agent runs its script in the sandbox and logs to its temp folder", async () => {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const thread = `t-fake-dev-${process.pid}`;
  const data = { title: "T", model: "fake", effort: "high", system: "", workspace, tools: [], provider: "fake" };
  appendEvent(db, "node-a", clock, { thread, type: "thread.created", data });
  const agents = builtinAgents({ file: noSettings, fakeModel: true, env: devEnv });
  const replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm: createFakeLlm([]), bus: createBus(), maxTokens: 1000, agents });
  appendEvent(db, "node-a", clock, { thread, type: "msg.user", data: { text: "Read a.txt", clientId: "c1" } });
  replies.start(thread);
  await Bun.sleep(5);
  while (replies.isRunning(thread)) await Bun.sleep(5);
  try {
    const ended = threadEvents(db, thread).filter((event) => event.type === "execution.ended").map((event) => event.data);
    expect(ended).toEqual([{ executionId: expect.any(String), outcome: "done" }]);
    const texts = threadEvents(db, thread).filter((event) => event.type === "msg.assistant").map((event) => (event.data as any).content[0]?.text);
    expect(texts).toEqual(["Reading the file.", "It says hello."]);
    const log = join(threadTempDir(thread), "fake-agent-log.jsonl");
    expect(existsSync(log)).toBe(true);
    const methods = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).method);
    expect(methods).toEqual(["initialize", "auth/status", "session/new", "session/prompt"]);
  } finally {
    await replies.stop(thread);
    rmSync(threadTempDir(thread), { recursive: true, force: true });
  }
}, 20000);
