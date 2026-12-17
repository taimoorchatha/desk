// .env files are hidden from sandboxed commands unless the owner turns
// readEnvFiles on for the workspace; writing them stays refused either way.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedSince, snapshot } from "../../src/checkpoints/git.ts";
import { bwrapArgs } from "../../src/sandbox/bwrap.ts";
import { defaultPolicy, sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "./required.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-envfiles-")));
const home = join(base, "home");
const ws = join(base, "ws");
const savedHome = process.env.HOME;
let tmp = "";
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
// SECURITY.md: bwrap can't match names, so on Linux only the .env files at
// the top of the workspace, as they are when a command starts, are protected.
const onlyTopEnvFiles = sandboxAvailable() === "bwrap";

beforeAll(() => {
  mkdirSync(home);
  mkdirSync(join(ws, "deep", "er"), { recursive: true });
  writeFileSync(join(ws, ".env"), "TOP-SECRET");
  writeFileSync(join(ws, ".ENV.local"), "UPPER-SECRET");
  writeFileSync(join(ws, "deep", "er", ".env.production"), "DEEP-SECRET");
  writeFileSync(join(ws, "prod.secrets"), "LINKED-SECRET");
  for (const name of [".env.example", ".env.sample", ".ENV.Template"]) writeFileSync(join(ws, name), `TEMPLATE ${name}`);
  symlinkSync(".env", join(ws, "notes.txt"));
  symlinkSync("../prod.secrets", join(ws, "deep", ".env"));
  mkdirSync(join(ws, "py", ".env", "bin"), { recursive: true });
  writeFileSync(join(ws, "py", ".env", "bin", "tool"), "VENV-TOOL");
  process.env.HOME = home;
  tmp = threadTempDir(`t-envfiles-${process.pid}`);
});

afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

function runIn(command: string, readEnvFiles = false): Promise<string> {
  const policy = defaultPolicy(ws, tmp, false, readEnvFiles);
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: tmp };
  const child = sandboxedSpawn(["/bin/sh", "-c", command], policy, { cwd: ws, env });
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  return new Promise((resolve) => child.once("close", () => resolve(output)));
}

describe.skipIf(noSandbox)("sandboxed commands and .env files", () => {
  test("a .env file can't be read, in any letter case, at any depth, or through a symlink", async () => {
    const commands = ["cat .env", "cat .ENV.local", "cat .Env.Local", "cat deep/er/.env.production", "cat notes.txt", "cat deep/.env"];
    for (const command of commands.filter((command) => !(onlyTopEnvFiles && command.includes("deep/")))) {
      const output = await runIn(command);
      expect(output).not.toContain("SECRET");
    }
  });

  test("a folder named .env, as Python virtualenvs often are, stays readable", async () => {
    const output = await runIn("ls py/.env && cat py/.env/bin/tool");
    expect(output).toBe("bin\nVENV-TOOL");
  });

  test("a hard link or a copy can't carry one out", async () => {
    const output = await runIn("ln .env hard; cp .env copy; cat hard copy");
    expect(output).not.toContain("TOP-SECRET");
  });

  test("the templates stay readable, and git status works with a tracked .env", async () => {
    const git = ["git", "-c", "user.name=t", "-c", "user.email=t@t"];
    Bun.spawnSync(["git", "init", "-q"], { cwd: ws });
    Bun.spawnSync([...git, "add", ".env"], { cwd: ws });
    Bun.spawnSync([...git, "commit", "-qm", "one"], { cwd: ws });
    const output = await runIn("cat .env.example .env.sample .ENV.Template && git status --short && echo GIT-OK");
    expect(output).toContain("TEMPLATE .env.example");
    expect(output).toContain("TEMPLATE .env.sample");
    expect(output).toContain("TEMPLATE .ENV.Template");
    expect(output).toContain("GIT-OK");
    expect(output).not.toContain("not permitted");
    rmSync(join(ws, ".git"), { recursive: true, force: true });
  });

  test("with the owner's switch on they can be read, but still not written", async () => {
    const output = await runIn("cat .env .ENV.local; echo CHANGED > .env", true);
    expect(output).toContain("TOP-SECRET");
    expect(output).toContain("UPPER-SECRET");
    expect(readFileSync(join(ws, ".env"), "utf8")).toBe("TOP-SECRET");
  });

  test("checkpoints still record a workspace that holds a .env", async () => {
    const storeRoot = join(base, "checkpoints");
    const commit = await snapshot(ws, { storeRoot });
    expect(await changedSince(ws, commit, { storeRoot })).toEqual([]);
  });

  test.skipIf(onlyTopEnvFiles)("with the switch off a new .env can't be written either", async () => {
    await runIn("echo X=1 > .env.new");
    expect(existsSync(join(ws, ".env.new"))).toBe(false);
  });
});

// bwrap's arguments can be checked anywhere; spawn.test.ts runs them on Linux.
describe("bwrap and .env files", () => {
  const nullBound = (args: string[]) => args.flatMap((arg, i) => (arg === "/dev/null" && args[i - 1] === "--ro-bind" ? [args[i + 1]] : []));

  test("each secret .env at the top of the workspace has /dev/null bound over it; the templates don't", () => {
    const args = bwrapArgs(["true"], defaultPolicy(ws, tmp, false), [home], ws);
    expect(nullBound(args)).toEqual(expect.arrayContaining([join(ws, ".env"), join(ws, ".ENV.local")]));
    expect(nullBound(args)).not.toContain(join(ws, ".env.example"));
    expect(args.join(" ")).toContain(`--ro-bind ${join(ws, ".env.example")} ${join(ws, ".env.example")}`);
  });

  test("with the owner's switch on, a .env is bound read-only instead", () => {
    const args = bwrapArgs(["true"], defaultPolicy(ws, tmp, false, true), [home], ws);
    expect(nullBound(args)).not.toContain(join(ws, ".env"));
    expect(args.join(" ")).toContain(`--ro-bind ${join(ws, ".env")} ${join(ws, ".env")}`);
  });
});
