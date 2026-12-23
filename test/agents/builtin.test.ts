// The agents desk can run a chat on, switched on and off by settings.json.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentLimits, builtinAgents } from "../../src/agents/index.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "desk-agents-builtin-")));
const file = join(dir, "settings.json");
const program = join(dir, "kiro-cli");
writeFileSync(program, "#!/bin/sh\n");
chmodSync(program, 0o755);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const states = (source: { file: string; fakeModel?: boolean }) =>
  Object.fromEntries(builtinAgents({ fakeModel: false, ...source }).map((agent) => [agent.profile.id, agent.state()]));

test("Kiro, Codex and Claude Agent are listed, each off until the owner switches it on", () => {
  expect(builtinAgents({ file: join(dir, "none.json") }).map((agent) => agent.profile.name)).toEqual(["Kiro", "Codex", "Claude Agent"]);
  expect(states({ file: join(dir, "none.json") })).toEqual({ kiro: { on: false }, codex: { on: false }, "claude-code": { on: false } });
});

test("a switch turned on finds the program at the owner's path, read again at each turn", () => {
  writeFileSync(file, JSON.stringify({ agents: { kiro: { on: true, path: program } } }));
  const [kiro] = builtinAgents({ file, fakeModel: false });
  expect(kiro!.state()).toEqual({ on: true, found: { program, folders: [dir] }, trustTools: false, deskTools: true });
  writeFileSync(file, JSON.stringify({ agents: { kiro: { on: false, path: program } } }));
  expect(kiro!.state()).toEqual({ on: false });
});

// Issue #103: so doctor can say claude is missing, not the adapter it found.
test("an agent on but not found names the program desk can't find", () => {
  const adapter = join(dir, "claude-agent-acp");
  writeFileSync(adapter, "#!/bin/sh\n");
  chmodSync(adapter, 0o755);
  writeFileSync(file, JSON.stringify({ agents: { "claude-code": { on: true, path: adapter }, kiro: { on: true, path: join(dir, "none") } } }));
  const savedPath = process.env.PATH;
  process.env.PATH = dir;
  try {
    expect(states({ file })["claude-code"]).toEqual({ on: true, missing: "claude", trustTools: false, deskTools: true });
    expect(states({ file }).kiro).toEqual({ on: true, missing: "kiro-cli", trustTools: false, deskTools: true });
  } finally {
    process.env.PATH = savedPath;
  }
});

// Issue #115: on by default, so a chat on an agent can start chats under it from the first message.
test("an agent gets desk's chat tools unless the owner turns them off", () => {
  writeFileSync(file, JSON.stringify({ agents: { kiro: { on: true, path: program, deskTools: false }, codex: { on: true, deskTools: true } } }));
  expect(states({ file }).kiro).toMatchObject({ on: true, deskTools: false });
  expect(states({ file }).codex).toMatchObject({ on: true, deskTools: true });
  writeFileSync(file, JSON.stringify({ agents: { kiro: { on: true, path: program, deskTools: "no" } } }));
  expect(states({ file }).kiro).toEqual({ on: false });
});

test("no real agent runs on the fake model, and a broken section switches every agent off", () => {
  writeFileSync(file, JSON.stringify({ agents: { kiro: { on: true, path: program } } }));
  expect(states({ file, fakeModel: true }).kiro).toEqual({ on: false });
  writeFileSync(file, JSON.stringify({ agents: { kiro: { on: "yes" } } }));
  expect(states({ file }).kiro).toEqual({ on: false });
});

test("the limits on live agent processes come from the same section", () => {
  writeFileSync(file, JSON.stringify({ agents: { maxLive: 2, idleMinutes: 1 } }));
  expect(agentLimits({ file })).toEqual({ maxLive: 2, idleMinutes: 1 });
  writeFileSync(file, JSON.stringify({ agents: { maxLive: 0 } }));
  expect(agentLimits({ file })).toEqual({ maxLive: undefined, idleMinutes: undefined });
});
