import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentPolicy } from "../../src/agents/profile.ts";
import { kiro } from "../../src/agents/profiles/kiro.ts";
import { sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

// The real sandbox, not just the policy: the shell folder the owner's .bashrc
// sources stays read-only inside Kiro's writable data folder.
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);

test.skipIf(noSandbox)("a command can write in Kiro's data folder but not in its shell folder", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "desk-ro-probe-")));
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    const ws = join(home, "ws");
    mkdirSync(ws);
    const tmp = threadTempDir(`t-ro-probe-${process.pid}`);
    const policy = agentPolicy(kiro, { program: "x", folders: [] }, ws, tmp);
    const data = join(home, ".local/share/kiro-cli");
    const proc = sandboxedSpawn(["/bin/sh", "-c", `echo a > ${data}/ok.txt; echo b > ${data}/shell/bashrc.pre.bash; mkdir ${data}/shell/x; true`], policy, { cwd: ws, env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: tmp } });
    await new Promise((done) => proc.on("exit", done));
    expect(existsSync(`${data}/ok.txt`)).toBe(true);
    expect(existsSync(`${data}/shell/bashrc.pre.bash`)).toBe(false);
    expect(existsSync(`${data}/shell/x`)).toBe(false);
  } finally {
    process.env.HOME = saved;
    rmSync(home, { recursive: true, force: true });
  }
});
