// An agent keeps the sandbox it started in (or its lack), and every later
// turn reuses it, so the sandbox's switch changing either way must start a
// new process on the chat's next turn (SBXSWITCH).
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSessions, type ChatOnAgent } from "../../src/agents/sessions.ts";
import { config } from "../../src/config.ts";
import { sandboxAvailable, sandboxStatus } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";
import { fakeAgent, fakeFound } from "./fake-profile.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-agent-switch-")));
const home = join(base, "home");
const ws = join(home, "ws");
const deskHome = join(base, "desk-home");
const permissions = join(deskHome, "permissions.json");
const saved = { HOME: process.env.HOME, home: config.home, unsandboxed: config.unsandboxed };
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
const sessions = createAgentSessions();
const thread = `t-agent-switch-${process.pid}`;

beforeAll(() => {
  mkdirSync(ws, { recursive: true });
  mkdirSync(deskHome);
  process.env.HOME = home;
  Object.assign(config, { home: deskHome, unsandboxed: false });
});
afterEach(() => sessions.stopAll());
afterAll(() => {
  process.env.HOME = saved.HOME;
  Object.assign(config, { home: saved.home, unsandboxed: saved.unsandboxed });
  rmSync(base, { recursive: true, force: true });
  rmSync(join(realpathSync(tmpdir()), `desk-${thread}`), { recursive: true, force: true });
});

const sandboxOn = (on: boolean) => writeFileSync(permissions, JSON.stringify({ rules: [], sandbox: { on } }));

test.skipIf(noSandbox)("a turn after the switch changes either way starts a new agent; one with no change reuses it", async () => {
  const fake = fakeAgent(thread, {});
  const chat: ChatOnAgent = { thread, workspace: ws, profile: fake.profile, found: fakeFound, hadTurns: false };
  const turn = () => sessions.run(chat, async ({ sessionId }) => sessionId);
  // Each process the chat gets says initialize once.
  const starts = () => fake.methods().filter((method) => method === "initialize").length;

  sandboxOn(false);
  await turn();
  await turn();
  expect(starts()).toBe(1);

  sandboxOn(true);
  await turn();
  expect(starts()).toBe(2);
  // The agent started with it off has gone, so nothing still runs unsandboxed.
  expect(sandboxStatus()).toEqual({ kind: sandboxAvailable() ?? null });
  await turn();
  expect(starts()).toBe(2);

  sandboxOn(false);
  await turn();
  expect(starts()).toBe(3);
}, 30_000);
