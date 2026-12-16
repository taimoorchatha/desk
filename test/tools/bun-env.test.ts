// While a workspace's .env files are hidden, run_command starts Bun with
// BUN_OPTIONS=--no-env-file, so `bun test` and `bun run` work in a project
// that has one. With the owner's switch on, Bun loads .env as usual.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { sandboxAvailable, threadTempDir } from "../../src/sandbox/index.ts";
import { runTool } from "../../src/tools/registry.ts";
import { runCommandTool } from "../../src/tools/run-command.ts";
import type { ToolCtx } from "../../src/types.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-bunenv-")));
const ws = join(base, "ws");
const home = join(base, "home");
const savedHome = process.env.HOME;
const signal = new AbortController().signal;
const thread = `t-bunenv-${process.pid}`;
const SHOW = 'console.log("DOTENV_KEY is", process.env.DOTENV_KEY ?? "unset");\n';
const BUN_COMMANDS = ["bun show.js", "bun run show", "bun test"];
const SLOW = 20_000;
// Seatbelt is where Bun failed on a hidden .env; bwrap hands it an empty file.
const notMac = process.platform !== "darwin";

beforeAll(() => {
  mkdirSync(home);
  mkdirSync(ws);
  writeFileSync(join(ws, ".env"), "DOTENV_KEY=DOTENV-SECRET\n");
  writeFileSync(join(ws, "show.js"), SHOW);
  writeFileSync(join(ws, "show.test.ts"), `import { test } from "bun:test";\ntest("shows", () => {\n  ${SHOW}});\n`);
  // The script starts a second bun, which must skip .env too.
  writeFileSync(join(ws, "package.json"), JSON.stringify({ name: "bunenv", scripts: { show: "bun show.js" } }));
  process.env.HOME = home;
});

afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
  rmSync(threadTempDir(thread), { recursive: true, force: true });
});

async function run(command: string, readEnvFiles?: boolean): Promise<string> {
  const ctx: ToolCtx = { workspace: ws, thread, signal, seen: new Map(), readEnvFiles };
  const result = await runTool([runCommandTool], { name: "run_command", input: { command } }, ctx);
  return result.output;
}

describe.skipIf(skipWithoutSandbox(sandboxAvailable() !== undefined))("Bun beside a .env file", () => {
  test("commands get BUN_OPTIONS=--no-env-file only while .env files are hidden", async () => {
    expect(await run('echo "[$BUN_OPTIONS]"')).toContain("[--no-env-file]");
    expect(await run('echo "[$BUN_OPTIONS]"', true)).toContain("[]");
  });

  test.skipIf(notMac)("bun run and bun test work beside a hidden .env, and its secret never appears", async () => {
    for (const command of BUN_COMMANDS) {
      const output = await run(command);
      expect(output).toContain("Exit code 0.");
      expect(output).toContain("DOTENV_KEY is unset");
      expect(output).not.toContain("DOTENV-SECRET");
      expect(output).not.toContain("Note:");
    }
    expect(await run("bun test")).toContain("1 pass");
  }, SLOW);

  test.skipIf(notMac)("with the owner's switch on, Bun loads .env as usual", async () => {
    for (const command of BUN_COMMANDS) {
      const output = await run(command, true);
      expect(output).toContain("Exit code 0.");
      expect(output).toContain("DOTENV_KEY is DOTENV-SECRET");
    }
  }, SLOW);

  test("a failed command beside a hidden .env says what desk did and what to do", async () => {
    const failed = await run("exit 3");
    expect(failed).toContain("Exit code 3.");
    expect(failed).toContain("desk runs Bun with BUN_OPTIONS=--no-env-file");
    expect(failed).toContain("Settings");
    expect(await run("true")).not.toContain("Note:");
    expect(await run("exit 3", true)).not.toContain("Note:");
  });

  // Unsandboxed, nothing hides .env, so the flag would only stop Bun loading it.
  test("an unsandboxed desk leaves BUN_OPTIONS alone and adds no note", async () => {
    const saved = config.unsandboxed;
    config.unsandboxed = true;
    try {
      expect(await run('echo "[$BUN_OPTIONS]"')).toContain("[]");
      expect(await run("exit 3")).not.toContain("Note:");
    } finally {
      config.unsandboxed = saved;
    }
  });

  test.skipIf(notMac)("a command that replaces BUN_OPTIONS fails as before, and is told to keep the flag", async () => {
    const output = await run("BUN_OPTIONS= bun show.js");
    expect(output).toContain("Exit code 1.");
    expect(output).not.toContain("DOTENV-SECRET");
    expect(output).toContain("a command that sets BUN_OPTIONS itself must keep that flag");
  });
});
