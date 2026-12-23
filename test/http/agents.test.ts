// GET /api/agents, registered through createCredentialRoutes: one row per
// agent for Settings, with no path, account or anything a program printed.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCredentialRoutes } from "../../src/http/credentials.ts";
import { createConnection } from "../../src/llm/connection.ts";
import { useFakeHome } from "../llm/fake-api.ts";
import { startDesk } from "./server.ts";

let fake: ReturnType<typeof useFakeHome>;
let desk: ReturnType<typeof startDesk>;
const savedPath = process.env.PATH;

function start(opts: { agents?: object; env?: Record<string, string>; forceFake?: boolean; signedIn?: boolean } = {}) {
  writeFileSync(join(fake.home, "settings.json"), JSON.stringify({ agents: opts.agents ?? {} }));
  const connection = createConnection({ home: fake.home, env: opts.env ?? {}, forceFake: opts.forceFake ?? false });
  desk = startDesk({ signedIn: opts.signedIn, extraRoutes: (guard) => createCredentialRoutes({ guard, connection }) });
}
const agents = async () => ((await (await desk.api("/api/agents")).json()) as { agents: Record<string, unknown>[] }).agents;
const row = (id: string, name: string, more: object = {}) => ({ id, name, found: false, missing: null, version: null, signedIn: null, on: false, trustTools: false, deskTools: true, personalOnly: false, ...more });

beforeEach(() => {
  fake = useFakeHome();
  // No real agent program on PATH can be found, let alone run.
  process.env.PATH = fake.home;
});
afterEach(() => {
  desk.stop();
  process.env.PATH = savedPath;
  fake.restore();
});

test("each agent is a row, off and not found until the owner installs it and switches it on", async () => {
  start();
  expect(await agents()).toEqual([
    row("kiro", "Kiro", { missing: "kiro-cli" }),
    row("codex", "Codex", { missing: "codex-acp" }),
    row("claude-code", "Claude Agent", { missing: "claude-agent-acp", personalOnly: true }),
  ]);
});

// Issue #103: the adapter alone can't run Claude Agent, and the row says claude is what's missing.
test("Claude Agent with its adapter but no claude names claude as the missing program", async () => {
  writeFileSync(join(fake.home, "claude-agent-acp"), "#!/bin/sh\n", { mode: 0o755 });
  start();
  expect((await agents())[2]).toEqual(row("claude-code", "Claude Agent", { missing: "claude", personalOnly: true }));
  writeFileSync(join(fake.home, "claude"), "#!/bin/sh\n", { mode: 0o755 });
  expect((await agents())[2]).toEqual(row("claude-code", "Claude Agent", { found: true, personalOnly: true }));
});

test("a program at the owner's path is found, switched off or on, and its path never leaves desk", async () => {
  const program = join(fake.home, "kiro-cli");
  writeFileSync(program, "#!/bin/sh\n", { mode: 0o755 });
  start({ agents: { kiro: { on: false, path: program } } });
  expect((await agents())[0]).toEqual(row("kiro", "Kiro", { found: true }));
  desk.stop();
  start({ agents: { kiro: { on: true, path: program } }, forceFake: true });
  expect((await agents())[0]).toEqual(row("kiro", "Kiro", { found: true, on: true }));
  expect(JSON.stringify(await agents())).not.toContain(fake.home);
});

test("desk's chat tools are on for each agent unless the owner turned them off", async () => {
  start({ agents: { kiro: { on: true, deskTools: false } } });
  const [kiro, codex] = await agents();
  expect(kiro).toMatchObject({ id: "kiro", on: true, deskTools: false });
  expect(codex).toMatchObject({ id: "codex", deskTools: true });
});

test("a dev desk's fake agent is a row of its own, always on", async () => {
  const script = join(import.meta.dir, "..", "agents", "scripts", "hello.json");
  start({ env: { DESK_DEV: "1", DESK_AGENT_FAKE: script }, forceFake: true });
  expect((await agents()).at(-1)).toEqual(row("fake", "Fake agent", { found: true, on: true }));
});

test("the route passes the guard", async () => {
  start({ signedIn: false });
  expect((await desk.api("/api/agents")).status).toBe(401);
});
