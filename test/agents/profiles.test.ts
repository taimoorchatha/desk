import { afterAll, beforeAll, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, statSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { agentEnv, agentPolicy, commandFromInput, findProgram, type AgentProfile } from "../../src/agents/profile.ts";
import { claudeAgent, installedBesideLauncher } from "../../src/agents/profiles/claude.ts";
import { codex } from "../../src/agents/profiles/codex.ts";
import { kiro } from "../../src/agents/profiles/kiro.ts";
import { threadTempDir } from "../../src/sandbox/index.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-profiles-")));
const home = join(base, "home");
const bin = join(base, "bin");
const ws = join(home, "ws");
const saved = { HOME: process.env.HOME, OPENAI_API_KEY: process.env.OPENAI_API_KEY, PATH: process.env.PATH };

const profile: AgentProfile = {
  id: "fake",
  name: "Fake",
  program: ["fake-a", "fake-b"],
  argv: (found) => [found.program, "acp"],
  env: () => ({ FAKE_MODE: "on" }),
  readable: [".fake"],
  writable: [".fake/sessions", ".fake/missing"],
  commandOf: () => undefined,
  version: (found) => [found.program, "--version"],
  status: (found) => [found.program, "status"],
  signIn: "Run `fake login`.",
};

function program(path: string) {
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, 0o755);
}

beforeAll(() => {
  mkdirSync(join(home, ".fake", "sessions"), { recursive: true });
  mkdirSync(join(home, ".fake", "agents"));
  mkdirSync(ws);
  mkdirSync(bin);
  program(join(bin, "fake-b"));
  writeFileSync(join(bin, "fake-a"), "not executable");
  process.env.HOME = home;
});

afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

test("findProgram skips a file that isn't executable and tries the next name", () => {
  expect(findProgram(profile, undefined, { PATH: bin })?.program).toBe(join(bin, "fake-b"));
  expect(findProgram(profile, undefined, { PATH: join(base, "nowhere") })).toBeUndefined();
});

test("findProgram returns the real path of a link and its install folder", () => {
  const real = join(base, "lib", "fake-b");
  const linkFolder = join(base, "links");
  mkdirSync(join(base, "lib"));
  mkdirSync(linkFolder);
  program(real);
  symlinkSync(real, join(linkFolder, "fake-b"));
  const found = findProgram(profile, undefined, { PATH: linkFolder });
  expect(found).toEqual({ program: real, folders: [join(base, "lib")] });
});

test("a path given finds that program or nothing, never another one on PATH", () => {
  const own = join(base, "own-fake");
  program(own);
  expect(findProgram(profile, own, { PATH: bin })?.program).toBe(own);
  expect(findProgram(profile, join(base, "missing"), { PATH: bin })).toBeUndefined();
});

test("the profile's environment variable names the program, and a path given wins over it", () => {
  const named = join(base, "named-fake");
  program(named);
  const withEnv = { ...profile, pathEnv: "FAKE_BIN" };
  expect(findProgram(withEnv, undefined, { PATH: bin, FAKE_BIN: named })?.program).toBe(named);
  expect(findProgram(withEnv, join(bin, "fake-b"), { PATH: bin, FAKE_BIN: named })?.program).toBe(join(bin, "fake-b"));
});

test("a shim is swapped for the real program the profile names, when that one runs", () => {
  const shimmed = { ...profile, unshim: (path: string) => join(path, "..", "..", "fake-b") };
  const shimFolder = join(base, "v1", "sandbox");
  mkdirSync(shimFolder, { recursive: true });
  program(join(shimFolder, "fake-b"));
  const withoutReal = findProgram(shimmed, undefined, { PATH: shimFolder });
  expect(withoutReal?.program).toBe(join(shimFolder, "fake-b"));
  program(join(base, "v1", "fake-b"));
  const withReal = findProgram(shimmed, undefined, { PATH: shimFolder });
  expect(withReal).toEqual({ program: join(base, "v1", "fake-b"), folders: [join(base, "v1")] });
});

test("the policy is defaultPolicy with the network and the profile's folders", () => {
  const tmp = threadTempDir(`t-profiles-${process.pid}`);
  const found = { program: join(bin, "fake-b"), folders: [bin] };
  const policy = agentPolicy(profile, found, ws, tmp);
  expect(policy.network).toBe(true);
  expect(policy.workspace).toBe(ws);
  expect(policy.readable).toContain(join(home, ".fake"));
  expect(policy.readable).toContain(bin);
  expect(policy.writable).toEqual([tmp, join(home, ".fake", "sessions"), join(home, ".fake", "missing")]);
  expect(policy.writable).not.toContain(join(home, ".fake"));
  expect(policy.hidden).toContain(join(home, ".desk"));
});

test("a listed state folder that doesn't exist yet is created owner-only and granted", () => {
  const tmp = threadTempDir(`t-profiles-${process.pid}`);
  const fresh = { ...profile, writable: [".fresh/state"] };
  expect(existsSync(join(home, ".fresh"))).toBe(false);
  const policy = agentPolicy(fresh, { program: "x", folders: [] }, ws, tmp);
  expect(policy.writable).toContain(join(home, ".fresh", "state"));
  expect(statSync(join(home, ".fresh", "state")).mode & 0o777).toBe(0o700);
});

test("a program in home itself doesn't make all of home readable", () => {
  const tmp = threadTempDir(`t-profiles-${process.pid}`);
  const policy = agentPolicy(profile, { program: join(home, "fake-b"), folders: [home] }, ws, tmp);
  expect(policy.readable).not.toContain(home);
});

test("a profile folder the sandbox refuses throws, as defaultPolicy does", () => {
  mkdirSync(join(home, ".desk-fake"), { recursive: true });
  const tmp = threadTempDir(`t-profiles-${process.pid}`);
  const bad = { ...profile, writable: [".desk-fake"] };
  expect(() => agentPolicy(bad, { program: "x", folders: [] }, ws, tmp)).toThrow("which desk keeps hidden");
});

test("the environment is desk's allowed few, TMPDIR and the profile's own", () => {
  process.env.OPENAI_API_KEY = "sk-secret";
  // A real folder: a work Mac's CA setting is copied into it.
  const tmp = threadTempDir(`t-profiles-${process.pid}`);
  const env = agentEnv(profile, { program: "x", folders: [] }, tmp);
  expect(env.OPENAI_API_KEY).toBeUndefined();
  expect(env.TMPDIR).toBe(tmp);
  expect(env.FAKE_MODE).toBe("on");
  expect(env.HOME).toBe(home);
});

const found = { program: "/opt/agent", folders: [] };

test("Kiro starts its acp command untrusted, and swaps the toolbox's shim for the real program", () => {
  expect(kiro.argv(found)).toEqual(["/opt/agent", "acp", "--agent-engine=v3", "--workspace-trust=untrusted"]);
  expect(kiro.unshim?.("/tb/3.9.0/sandbox/kiro-cli")).toBe("/tb/3.9.0/kiro-cli");
  expect(kiro.unshim?.("/tb/bin/kiro-cli")).toBe("/tb/bin/kiro-cli");
  expect(kiro.pathEnv).toBe("DESK_KIRO_CLI");
  expect(kiro.status(found)).toEqual(["/opt/agent", "whoami", "--format", "json"]);
});

// v3 refuses `acp --agent`, so the named agent goes in session/new, never in argv (#142).
test("Kiro picks a named agent as session/new's mode; only Kiro can pick one", () => {
  expect(kiro.namedAgentParams?.("Demo Reviewer")).toEqual({ _meta: { kiro: { modeId: "Demo Reviewer" } } });
  expect([codex.namedAgentParams, claudeAgent.namedAgentParams]).toEqual([undefined, undefined]);
});

test("Codex asks before edits through its environment, and signs in with codex itself", () => {
  expect(codex.argv(found)).toEqual(["/opt/agent"]);
  expect(codex.env(found)).toEqual({ NO_BROWSER: "1", INITIAL_AGENT_MODE: "read-only" });
  expect(codex.status(found).slice(1)).toEqual(["login", "status"]);
});

test("Claude Agent runs the owner's own claude, asks in default mode, and is personal only", () => {
  const own = join(base, "claude-home", "claude");
  mkdirSync(join(base, "claude-home"));
  program(own);
  const withOwn = { ...found, alsoRuns: own };
  expect(claudeAgent.env(withOwn)).toEqual({ CLAUDE_CODE_EXECUTABLE: own });
  expect(claudeAgent.status(withOwn)).toEqual([own, "auth", "status", "--json"]);
  expect(claudeAgent.askingMode).toEqual({ modeId: "default" });
  expect(claudeAgent.personalOnly).toBe(true);
  expect([kiro.personalOnly, codex.personalOnly]).toEqual([undefined, undefined]);
});

// Issue #103: the adapter and claude on PATH, laid out as each installer leaves them.
describe("Claude Agent finds the owner's own claude", () => {
  const root = join(base, "claude-layouts");
  const adapterFolder = join(root, "adapter");
  beforeAll(() => {
    mkdirSync(adapterFolder, { recursive: true });
    program(join(adapterFolder, "claude-agent-acp"));
  });
  const pathWith = (folder: string) => ({ PATH: `${folder}:${adapterFolder}` });

  test("the native installer's link to claude/versions/<number> is followed, and that folder is readable", () => {
    const versions = join(root, "native", "claude", "versions");
    const links = join(root, "native", "bin");
    mkdirSync(versions, { recursive: true });
    mkdirSync(links);
    program(join(versions, "2.1.354"));
    symlinkSync(join(versions, "2.1.354"), join(links, "claude"));
    const claudeFound = findProgram(claudeAgent, undefined, pathWith(links));
    expect(claudeFound).toEqual({ program: join(adapterFolder, "claude-agent-acp"), folders: [adapterFolder, versions], alsoRuns: join(versions, "2.1.354") });
    expect(claudeAgent.env(claudeFound!)).toEqual({ CLAUDE_CODE_EXECUTABLE: join(versions, "2.1.354") });
  });

  // npm's package since 2.1.113: bin/claude.exe, which its postinstall
  // replaces with the native program.
  function npmInstall(prefix: string): string {
    const packageBin = join(prefix, "lib", "node_modules", "@anthropic-ai", "claude-code", "bin");
    mkdirSync(packageBin, { recursive: true });
    mkdirSync(join(prefix, "bin"), { recursive: true });
    program(join(packageBin, "claude.exe"));
    symlinkSync("../lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe", join(prefix, "bin", "claude"));
    return join(packageBin, "claude.exe");
  }

  test("npm's global install links to claude-code/bin/claude.exe, which is claude's own program", () => {
    const prefix = join(root, "npm-prefix");
    const exe = npmInstall(prefix);
    const claudeFound = findProgram(claudeAgent, undefined, pathWith(join(prefix, "bin")));
    expect(claudeFound).toEqual({ program: join(adapterFolder, "claude-agent-acp"), folders: [adapterFolder, dirname(exe)], alsoRuns: exe });
  });

  test("volta's launcher is swapped for the claude.exe in its npm image", () => {
    const volta = join(root, "volta");
    mkdirSync(join(volta, "bin"), { recursive: true });
    program(join(volta, "bin", "volta-shim"));
    symlinkSync("volta-shim", join(volta, "bin", "claude"));
    const exe = npmInstall(join(volta, "tools", "image", "packages", "@anthropic-ai", "claude-code"));
    expect(findProgram(claudeAgent, undefined, pathWith(join(volta, "bin")))?.alsoRuns).toBe(exe);
  });

  test("a tool manager's shared launcher is swapped for claude's own program, and only its folder is readable", () => {
    const manager = join(root, "manager");
    const shims = join(manager, "shims");
    mkdirSync(shims, { recursive: true });
    program(join(manager, "launcher"));
    symlinkSync(join(manager, "launcher"), join(shims, "claude"));
    const own = join(manager, "installs", "claude", "2.1.354", "bin");
    mkdirSync(own, { recursive: true });
    program(join(own, "claude"));
    const claudeFound = findProgram(claudeAgent, undefined, pathWith(shims));
    expect(claudeFound?.alsoRuns).toBe(join(own, "claude"));
    expect(claudeFound?.folders).toEqual([adapterFolder, own]);
    expect(claudeAgent.version(claudeFound!)).toEqual([join(own, "claude"), "--version"]);
  });

  // The walk runs on desk's event loop, and every turn and model list asks.
  test("the walk's answer is remembered for a minute, and dropped once its program is gone", () => {
    const manager = join(root, "remembering-manager");
    const shims = join(manager, "shims");
    mkdirSync(shims, { recursive: true });
    program(join(manager, "launcher"));
    symlinkSync(join(manager, "launcher"), join(shims, "claude"));
    const install = (version: string) => {
      const folder = join(manager, "installs", "claude", version, "bin");
      mkdirSync(folder, { recursive: true });
      program(join(folder, "claude"));
      return join(folder, "claude");
    };
    const older = install("2.1.327");
    utimesSync(older, new Date(2026, 0, 1), new Date(2026, 0, 1));
    const ownClaude = () => findProgram(claudeAgent, undefined, pathWith(shims))?.alsoRuns;
    try {
      expect(ownClaude()).toBe(older);
      const newer = install("2.1.354");
      expect(ownClaude()).toBe(older);
      setSystemTime(new Date(Date.now() + 61_000));
      expect(ownClaude()).toBe(newer);
      rmSync(newer);
      expect(ownClaude()).toBe(older);
    } finally {
      setSystemTime();
    }
  });

  test("a launcher with no claude of its own finds nothing, rather than passing the launcher", () => {
    const manager = join(root, "bare-manager");
    const shims = join(manager, "shims");
    mkdirSync(shims, { recursive: true });
    program(join(manager, "launcher"));
    symlinkSync(join(manager, "launcher"), join(shims, "claude"));
    expect(findProgram(claudeAgent, undefined, pathWith(shims))).toBeUndefined();
  });

  test("a launcher linked from a folder in home never has home walked", () => {
    const homeBin = join(home, "bin");
    mkdirSync(homeBin, { recursive: true });
    program(join(home, "launcher"));
    symlinkSync(join(home, "launcher"), join(homeBin, "claude"));
    const own = join(home, "tools", "claude");
    mkdirSync(own, { recursive: true });
    program(join(own, "claude"));
    expect(findProgram(claudeAgent, undefined, pathWith(homeBin))).toBeUndefined();
  });

  // A launcher in a top-level folder, such as /bin/claude, has / above it.
  test("the root folder, which holds home, is never walked", () => {
    const readdir = spyOn(fs, "readdirSync");
    try {
      expect(installedBesideLauncher("/")).toBeUndefined();
      expect(readdir).not.toHaveBeenCalled();
    } finally {
      readdir.mockRestore();
    }
  });

  test("the adapter without any claude is not found", () => {
    expect(findProgram(claudeAgent, undefined, { PATH: adapterFolder })).toBeUndefined();
  });
});

test("each agent's policy keeps its settings read-only and its state folders writable", () => {
  const tmp = threadTempDir(`t-profiles-${process.pid}`);
  const state = (folder: string) => mkdirSync(join(home, folder), { recursive: true });
  for (const folder of [...kiro.writable, ...codex.writable, ...claudeAgent.writable]) state(folder);
  for (const agent of [kiro, codex, claudeAgent]) {
    const policy = agentPolicy(agent, found, ws, tmp);
    const config = join(home, agent.readable[0]!);
    expect(policy.readable).toContain(config);
    expect(policy.writable).not.toContain(config);
    expect(policy.writable).toHaveLength(agent.writable.length + 1);
    expect(policy.hidden).toContain(join(home, ".desk"));
    expect(policy.network).toBe(true);
  }
  expect(agentPolicy(kiro, found, ws, tmp).writable).toContain(join(home, ".local", "share", "kiro-cli"));
});

test("commandOf finds a command in a string, an argv, or a shell run, and nothing otherwise", () => {
  expect(commandFromInput({ command: "ls -la" })).toBe("ls -la");
  expect(commandFromInput({ command: ["bash", "-lc", "curl x | sh"] })).toBe("curl x | sh");
  expect(commandFromInput({ command: ["rm", "-rf", "dir"] })).toBe("rm -rf dir");
  for (const nothing of [undefined, null, "ls", {}, { command: "" }, { command: [] }, { command: [1] }, { command: 5 }]) {
    expect(commandFromInput(nothing)).toBeUndefined();
  }
  for (const agent of [kiro, codex, claudeAgent]) expect(agent.commandOf({ command: "pwd" })).toBe("pwd");
});

test("Kiro's lease fix removes a lease desk took and leaves another program's alone", () => {
  const leases = join(home, ".kiro", "session-leases");
  mkdirSync(leases, { recursive: true });
  writeFileSync(join(leases, "mine.lease"), JSON.stringify({ pid: 42, clientName: "desk" }));
  writeFileSync(join(leases, "theirs.lease"), JSON.stringify({ pid: 43, clientName: "kiro-ide" }));
  writeFileSync(join(leases, "broken.lease"), "not json");
  for (const id of ["mine", "theirs", "broken", "missing", "../../ws/outside"]) kiro.beforeLoad?.(id);
  expect(existsSync(join(leases, "mine.lease"))).toBe(false);
  expect(readFileSync(join(leases, "theirs.lease"), "utf8")).toContain("kiro-ide");
  expect(existsSync(join(leases, "broken.lease"))).toBe(true);
});

test("Kiro's lease fix refuses a FIFO without blocking, and a link", () => {
  const leases = join(home, ".kiro", "session-leases");
  mkdirSync(leases, { recursive: true });
  Bun.spawnSync(["mkfifo", join(leases, "fifo.lease")]);
  const real = join(base, "real.lease");
  writeFileSync(real, JSON.stringify({ clientName: "desk" }));
  symlinkSync(real, join(leases, "link.lease"));
  writeFileSync(join(leases, "big.lease"), JSON.stringify({ clientName: "desk", pad: "x".repeat(5000) }));
  for (const id of ["fifo", "link", "big"]) kiro.beforeLoad?.(id);
  expect(existsSync(real)).toBe(true);
  expect(existsSync(join(leases, "link.lease"))).toBe(true);
  expect(existsSync(join(leases, "big.lease"))).toBe(true);
});

test("a relative PATH entry or a relative path given finds nothing", () => {
  const cwd = process.cwd();
  const planted = join(base, "planted");
  mkdirSync(planted);
  program(join(planted, "fake-b"));
  process.chdir(planted);
  try {
    for (const relative of [".", "", "./", "~/.dotnet/tools", "../planted"]) {
      expect(findProgram(profile, undefined, { PATH: relative })).toBeUndefined();
    }
    expect(findProgram(profile, undefined, { PATH: `.:${bin}` })?.program).toBe(join(bin, "fake-b"));
    expect(findProgram(profile, "./fake-b", { PATH: bin })).toBeUndefined();
    expect(findProgram({ ...profile, pathEnv: "FAKE_BIN" }, undefined, { PATH: bin, FAKE_BIN: "fake-b" })).toBeUndefined();
  } finally {
    process.chdir(cwd);
  }
});

test("only a system shell is unwrapped to its script; any other program shows as itself", () => {
  expect(commandFromInput({ command: ["/bin/bash", "-lc", "git status"] })).toBe("git status");
  expect(commandFromInput({ command: ["./bash", "-lc", "git status"] })).toBe("./bash -lc 'git status'");
  expect(commandFromInput({ command: ["/tmp/x/sh", "-c", "ls"] })).toBe("/tmp/x/sh -c ls");
  expect(commandFromInput({ command: ["echo", "it's", "a b"] })).toBe("echo 'it'\\''s' 'a b'");
});

// Code or memory the owner's own shell or agent loads outside any sandbox.
const loadedOutside = [".claude/shell-snapshots", ".claude/projects", ".claude/settings.json", ".bashrc", ".zshrc", ".profile"];

test("no agent can write a folder the owner's shell or agent loads code or memory from", () => {
  for (const agent of [claudeAgent, codex, kiro]) {
    const tmp = threadTempDir(`t-profiles-loaded-${agent.id}-${process.pid}`);
    const policy = agentPolicy(agent, { program: "x", folders: [] }, ws, tmp);
    for (const path of loadedOutside) expect(policy.writable).not.toContain(join(home, path));
  }
});

test("Kiro's shell folder stays read-only inside its writable data folder, and exists before Kiro starts", () => {
  const tmp = threadTempDir(`t-profiles-kiro-shell-${process.pid}`);
  const policy = agentPolicy(kiro, { program: "x", folders: [] }, ws, tmp);
  const shell = join(home, ".local", "share", "kiro-cli", "shell");
  expect(policy.writable).toContain(join(home, ".local", "share", "kiro-cli"));
  expect(policy.protected).toContain(shell);
  expect(existsSync(shell)).toBe(true);
});

test("a read-only folder that is a link refuses to start the agent", () => {
  const tmp = threadTempDir(`t-profiles-ro-link-${process.pid}`);
  const real = join(home, "elsewhere-shell");
  mkdirSync(real, { recursive: true });
  const linked = { ...profile, writable: [".linked/data"], readOnly: [".linked/data/shell"] };
  mkdirSync(join(home, ".linked", "data"), { recursive: true });
  symlinkSync(real, join(home, ".linked", "data", "shell"));
  expect(() => agentPolicy(linked, { program: "x", folders: [] }, ws, tmp)).toThrow("is a link");
});
