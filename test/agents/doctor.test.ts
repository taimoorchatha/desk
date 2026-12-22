import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkAgents } from "../../src/agents/doctor.ts";
import { NETWORK_ENV, type AgentProfile } from "../../src/agents/profile.ts";
import { claudeAgent } from "../../src/agents/profiles/claude.ts";
import type { AgentBackend } from "../../src/agents/turn.ts";
import { parseArgs } from "../../src/cli/args.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { freePort, runDesk, tempHome } from "../cli/run.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

// The fake agent's programs are bun with a line of code, so no real agent
// program ever runs. HOME is a temp folder, as the agent's sandbox sees it.
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-agent-doctor-")));
const home = join(base, "home");
const scripts = join(home, "fake-scripts");
const savedHome = process.env.HOME;
const savedKey = process.env.ANTHROPIC_API_KEY;
// A work Mac's own proxy and CA settings would add an "Agent network" line.
const savedNetwork = Object.fromEntries(NETWORK_ENV.map((name) => [name, process.env[name]]));
const bun = process.execPath;
const found = { program: bun, folders: [dirname(bun)] };
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);

beforeAll(() => {
  mkdirSync(scripts, { recursive: true });
  process.env.HOME = home;
  for (const name of NETWORK_ENV) delete process.env[name];
});

afterAll(() => {
  process.env.HOME = savedHome;
  for (const [name, value] of Object.entries(savedNetwork)) if (value !== undefined) process.env[name] = value;
  if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedKey;
  rmSync(base, { recursive: true, force: true });
});

const code = (line: string) => [bun, "-e", line];

function fakeProfile(changes: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id: "test-agent",
    name: "Fake agent",
    program: ["fake-agent"],
    argv: (program) => [program.program, join(import.meta.dir, "fake-agent.ts")],
    env: () => ({}),
    readable: ["fake-scripts"],
    writable: [],
    commandOf: () => undefined,
    version: () => code("console.log('fake-agent 1.2.3 (build 77)')"),
    status: () => code("process.exit(0)"),
    signIn: "Run `fake login` in a terminal.",
    ...changes,
  };
}

const on = (profile: AgentProfile, at = found): AgentBackend => ({ profile, state: () => ({ on: true, found: at }) });
const off = (profile: AgentProfile): AgentBackend => ({ profile, state: () => ({ on: false }) });
const check = (agents: AgentBackend[], options = {}) => checkAgents({ agents, fakeModel: false, start: false, ...options });

test("an agent that is off gets a line and none of its programs run", async () => {
  const marker = join(base, "ran");
  const writesMarker = () => code(`require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`);
  const kiroLike = fakeProfile({ name: "Kiro", version: writesMarker, status: writesMarker });
  const claudeLike = fakeProfile({ name: "Claude Agent", personalOnly: true, version: writesMarker, status: writesMarker });
  expect(await check([off(kiroLike), off(claudeLike)])).toEqual([
    { name: "Kiro", ok: true, detail: "off (turn on in Settings, Agents)" },
    { name: "Claude Agent", ok: true, detail: "off (personal use only; turn on in Settings, Agents)" },
  ]);
  expect(existsSync(marker)).toBe(false);
});

// On the fake model every real agent is off, so only a dev desk's fake agent is listed.
test("the fake model lists only the agents that are on, as the picker does", async () => {
  const kiroLike = off(fakeProfile({ id: "kiro", name: "Kiro" }));
  const missingFake: AgentBackend = { profile: fakeProfile({ id: "fake" }), state: () => ({ on: true }) };
  expect(await checkAgents({ agents: [kiroLike, missingFake], fakeModel: true })).toEqual([
    { name: "Fake agent", ok: true, detail: "Test agent; on, but not found", fix: "install fake-agent and sign in in a terminal, or turn Fake agent off in Settings, Agents." },
  ]);
});

test("an agent that is on but not found, or whose sign-in program isn't on PATH, says what to install", async () => {
  const missing: AgentBackend = { profile: fakeProfile(), state: () => ({ on: true }) };
  const noCodex = on(fakeProfile({ status: () => ["codex", "login", "status"] }), { program: "/opt/acp/codex-acp", folders: ["/opt/acp"] });
  expect(await check([missing, noCodex])).toEqual([
    { name: "Fake agent", ok: true, detail: "on, but not found", fix: "install fake-agent and sign in in a terminal, or turn Fake agent off in Settings, Agents." },
    { name: "Fake agent", ok: true, detail: "codex-acp found, but codex isn't on PATH", fix: "install codex." },
  ]);
});

// Issue #103: Claude Agent's adapter can be found without the claude it runs.
test("an agent found without the second program it runs names that program, not the adapter", async () => {
  const noClaude: AgentBackend = { profile: fakeProfile({ program: ["claude-agent-acp"] }), state: () => ({ on: true, missing: "claude" }) };
  expect(await check([noClaude])).toEqual([{ name: "Fake agent", ok: true, detail: "claude-agent-acp found, but claude isn't found", fix: "install claude." }]);
});

describe.skipIf(noSandbox)("the version and signed-in checks", () => {
  test("print the version and whether it is signed in, never what the status command printed", async () => {
    const chatty = fakeProfile({ status: () => code("console.log('token sk-do-not-print'); console.error('sk-do-not-print'); process.exit(0)") });
    const [line] = await check([on(chatty)]);
    expect(line).toEqual({ name: "Fake agent", ok: true, detail: "bun 1.2.3, signed in" });
    expect(JSON.stringify(line)).not.toContain("sk-do-not-print");
  });

  test("a status command that exits non-zero means signed out, and the fix is the profile's sign-in", async () => {
    const signedOut = fakeProfile({ status: () => code("console.log('not logged in'); process.exit(1)") });
    expect(await check([on(signedOut)])).toEqual([
      { name: "Fake agent", ok: true, detail: "bun 1.2.3, not signed in", fix: "run `fake login` in a terminal." },
    ]);
  });

  test("a version older than the profile's minimum asks for an update", async () => {
    const old = fakeProfile({ minVersion: "2.0.0" });
    expect(await check([on(old)])).toEqual([{ name: "Fake agent", ok: true, detail: "bun 1.2.3, older than 2.0.0", fix: "update it to 2.0.0 or later." }]);
  });

  test("a status command that never answers is stopped at the timeout", async () => {
    const hangs = fakeProfile({ status: () => code("setInterval(() => {}, 1000)") });
    const began = performance.now();
    const [line] = await check([on(hangs)], { timeoutMs: 1500 });
    expect(performance.now() - began).toBeLessThan(10_000);
    expect(line).toMatchObject({ ok: true, detail: "bun 1.2.3; its sign-in check didn't answer in 1.5 s" });
    expect(line!.fix).toStartWith("run `bun -e setInterval");
  }, 20_000);

  // On macOS the timeout only stops the check's own session, so a detached
  // child would hold its pipes, and doctor, for as long as it lives.
  test("a check that exits leaving a detached child on its pipes answers at once", async () => {
    const leavesChild = `require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] }).unref(); process.exit(0)`;
    const began = performance.now();
    const [line] = await check([on(fakeProfile({ status: () => code(leavesChild) }))], { timeoutMs: 1500 });
    expect(performance.now() - began).toBeLessThan(5000);
    expect(line).toEqual({ name: "Fake agent", ok: true, detail: "bun 1.2.3, signed in" });
  }, 20_000);

  // Claude Code's native installer links `claude` to versions/<number>.
  test("Claude Agent's checks are shown as claude, not by the version-named file they run", async () => {
    const versions = join(base, "claude", "versions");
    const bin = join(base, "claude", "bin");
    mkdirSync(versions, { recursive: true });
    mkdirSync(bin, { recursive: true });
    const real = join(versions, "2.1.353");
    const fakeClaude = (auth: string) => {
      writeFileSync(real, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.353 (Claude Code)"; exit 0; fi\n${auth}\n`, { mode: 0o755 });
    };
    if (!existsSync(join(bin, "claude"))) symlinkSync(real, join(bin, "claude"));
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath}`;
    try {
      const claudeFound = { program: bun, folders: [dirname(bun), versions], alsoRuns: real };
      fakeClaude("exit 0");
      expect(await check([on(claudeAgent, claudeFound)])).toEqual([{ name: "Claude Agent", ok: true, detail: "claude 2.1.353, signed in" }]);
      fakeClaude("exec sleep 30");
      const [line] = await check([on(claudeAgent, claudeFound)], { timeoutMs: 1500 });
      expect(line!.fix).toBe("run `claude auth status --json` in a terminal to see why.");
    } finally {
      process.env.PATH = savedPath;
    }
  }, 20_000);

  test("run inside the agent's sandbox, without desk's environment", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-not-for-agents";
    const outside = join(home, "written-by-the-check");
    // "Signed in" only if the write to home is refused and the key is absent.
    const probe = `try { require("fs").writeFileSync(${JSON.stringify(outside)}, "x") } catch { process.exit(process.env.ANTHROPIC_API_KEY ? 3 : 0) } process.exit(4)`;
    const [line] = await check([on(fakeProfile({ status: () => code(probe) }))]);
    expect(line!.detail).toBe("bun 1.2.3, signed in");
    expect(existsSync(outside)).toBe(false);
  });
});

// acp.md decision 11: DESK_AGENT_FAKE adds the fake agent to doctor, marked "Test agent".
test.skipIf(noSandbox)("a dev desk given DESK_AGENT_FAKE lists the fake agent on the fake model, marked Test agent", async () => {
  const script = join(scripts, "dev.json");
  writeFileSync(script, "{}");
  const saved = { DESK_DEV: process.env.DESK_DEV, DESK_AGENT_FAKE: process.env.DESK_AGENT_FAKE };
  process.env.DESK_DEV = "1";
  process.env.DESK_AGENT_FAKE = script;
  try {
    expect(await checkAgents({ fakeModel: true, start: false })).toEqual([
      { name: "Fake agent", ok: true, detail: `Test agent; bun ${Bun.version}, signed in` },
    ]);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

describe.skipIf(noSandbox)("desk doctor --agents", () => {
  const scripted = (file: string, script: object) => {
    const path = join(scripts, file);
    writeFileSync(path, JSON.stringify(script));
    return fakeProfile({ env: () => ({ FAKE_ACP_SCRIPT: path }) });
  };

  test("starts each agent that is on, opens a session and says how long it took", async () => {
    const lines = await check([on(scripted("ready.json", {})), off(fakeProfile({ name: "Off agent" }))], { start: true });
    expect(lines.map((line) => line.name)).toEqual(["Fake agent", "Fake agent start", "Off agent"]);
    expect(lines[1]).toMatchObject({ ok: true });
    expect(lines[1]!.detail).toMatch(/^ready in \d+\.\d s$/);
  }, 30_000);

  test("an agent that won't open a session fails the start line with its reason", async () => {
    const [, signedOut] = await check([on(scripted("signed-out.json", { authStatus: "unauthenticated" }))], { start: true });
    expect(signedOut).toEqual({ name: "Fake agent start", ok: false, detail: "Fake agent isn't signed in. Run `fake login` in a terminal, then send again." });
    const [, hangs] = await check([on(scripted("hangs.json", { hangOn: "session/new" }))], { start: true, startTimeoutMs: 1500 });
    expect(hangs).toEqual({ name: "Fake agent start", ok: false, detail: "not ready in 1.5 s" });
  }, 30_000);

  test("without --agents nothing is started", async () => {
    const lines = await check([on(scripted("unused.json", {}))], { start: undefined });
    expect(lines.map((line) => line.name)).toEqual(["Fake agent"]);
  });
});

test("--agents goes only with doctor, and desk doctor accepts it", () => {
  expect(parseArgs(["doctor", "--agents"])).toEqual({ action: "doctor", agents: true });
  expect(parseArgs(["--agents"])).toBe("--agents goes only with doctor");
  expect(parseArgs(["link", "--agents"])).toBe("--agents goes only with doctor");
});

// The real entry point, on a real model setting with no key: the agents'
// lines come from desk's own settings.json, after the ChatGPT line.
test("desk doctor prints a line per agent from settings.json", () => {
  const desk = tempHome();
  try {
    const env: Record<string, string> = { ...desk.env };
    delete env.DESK_LLM;
    mkdirSync(env.DESK_HOME!, { mode: 0o700 });
    const missing = join(desk.base, "no-such-kiro");
    writeFileSync(join(env.DESK_HOME!, "settings.json"), JSON.stringify({ agents: { kiro: { on: true, path: missing } } }));
    const run = runDesk(["doctor", "--agents", "--json", "--port", String(freePort())], env);
    const checks = JSON.parse(run.stdout) as { name: string; detail: string }[];
    const agentLines = checks.filter((line) => ["Kiro", "Codex", "Claude Agent"].includes(line.name));
    expect(agentLines.map((line) => `${line.name}: ${line.detail}`)).toEqual([
      "Kiro: on, but not found",
      "Codex: off (turn on in Settings, Agents)",
      "Claude Agent: off (personal use only; turn on in Settings, Agents)",
    ]);
    expect(checks.some((line) => line.name.endsWith(" start"))).toBe(false);
  } finally {
    rmSync(desk.base, { recursive: true, force: true });
  }
}, 40_000);
