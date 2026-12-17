// Issue #18: every program shares the temp folders and mounted disks, so
// commands can't read them. The workspace and the thread's own temp folder
// stay reachable, even when they sit inside one of those folders.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { defaultPolicy, sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-temp-")));
const home = join(base, "home");
const ws = realpathSync(mkdtempSync("/tmp/desk-temp-ws-"));
const savedHome = process.env.HOME;
const planted = [
  join(tmpdir(), `desk-temp-secret-${process.pid}`),
  join(`/tmp/desk-temp-secret-${process.pid}`),
  join(`/var/tmp/desk-temp-secret-${process.pid}`),
];
let tmp = "";
let otherThread = "";

beforeAll(() => {
  mkdirSync(home);
  process.env.HOME = home;
  for (const path of planted) writeFileSync(path, "TEMP-SECRET");
  tmp = threadTempDir(`t-temp-${process.pid}`);
  otherThread = threadTempDir(`t-temp-other-${process.pid}`);
  writeFileSync(join(otherThread, "notes"), "OTHER-THREAD");
});

afterAll(() => {
  process.env.HOME = savedHome;
  for (const path of [base, ws, tmp, otherThread, ...planted]) rmSync(path, { recursive: true, force: true });
});

type Run = { code: number | null; output: string };

function runIn(command: string): Promise<Run> {
  const policy = defaultPolicy(ws, tmp, false);
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: tmp };
  const child = sandboxedSpawn(["/bin/sh", "-c", command], policy, { cwd: ws, env });
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  return new Promise((resolve) => child.once("close", (code) => resolve({ code, output })));
}

describe.skipIf(!sandboxAvailable())("temp folders and mounted disks", () => {
  test("a command can't read other programs' temp files", async () => {
    for (const path of planted) {
      const run = await runIn(`cat ${path}`);
      expect(run.code).not.toBe(0);
      expect(run.output).not.toContain("TEMP-SECRET");
    }
  });

  test("a command can't list the temp folders", async () => {
    const run = await runIn(`ls -A ${tmpdir()} /tmp /var/tmp`);
    expect(run.output.includes("desk-temp-secret")).toBe(false);
  });

  test("a command can't read another thread's temp folder", async () => {
    const run = await runIn(`cat ${join(otherThread, "notes")}`);
    expect(run.code).not.toBe(0);
    expect(run.output).not.toContain("OTHER-THREAD");
  });

  test("a command can't list mounted disks", async () => {
    const run = await runIn("ls /Volumes");
    expect(run.code).not.toBe(0);
  });

  test("the thread's own temp folder and a workspace under /tmp stay readable and writable", async () => {
    const command = 'echo w > a.txt && cat a.txt && echo t > "$TMPDIR/t" && cat "$TMPDIR/t"';
    expect(await runIn(command)).toEqual({ code: 0, output: "w\nt\n" });
    expect(await runIn(`cat /tmp/${basename(ws)}/a.txt`)).toEqual({ code: 0, output: "w\n" });
  });

  test("/usr/bin/git still reads xcrun's cache, so it runs quietly", async () => {
    execFileSync("/usr/bin/git", ["--version"]); // writes the cache if it's missing
    const run = await runIn("/usr/bin/git --version");
    expect(run.code).toBe(0);
    expect(run.output).toStartWith("git version");
  });
});

// macOS keeps each user's temp folder at a fixed place, whatever desk's own
// TMPDIR says: desk started over ssh or from cron has none, so tmpdir() is /tmp.
// A skipped describe's body still runs, so getconf, which Linux lacks, waits for beforeAll.
describe.skipIf(sandboxAvailable() !== "seatbelt")("the per-user temp folder, whatever TMPDIR says", () => {
  let userTemp = "";
  let secret = "";
  const savedTmpdir = process.env.TMPDIR;

  beforeAll(() => {
    userTemp = realpathSync(execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"]).toString().trim());
    secret = join(userTemp, `desk-temp-user-${process.pid}`);
    writeFileSync(secret, "USER-TEMP-SECRET");
  });
  afterAll(() => {
    process.env.TMPDIR = savedTmpdir;
    rmSync(secret, { force: true });
  });

  for (const tmpdirSetting of ["unset", "elsewhere"]) {
    test(`stays unreadable when desk's TMPDIR is ${tmpdirSetting}, and git still runs`, async () => {
      if (tmpdirSetting === "unset") delete process.env.TMPDIR;
      if (tmpdirSetting === "elsewhere") process.env.TMPDIR = join(base, "elsewhere");
      const read = await runIn(`cat ${secret}`);
      const list = await runIn(`ls -A ${userTemp}`);
      const git = await runIn("/usr/bin/git --version");
      process.env.TMPDIR = savedTmpdir;
      expect(read.output.includes("USER-TEMP-SECRET")).toBe(false);
      expect(list.code).not.toBe(0);
      expect(git).toEqual({ code: 0, output: expect.stringMatching(/^git version [^\n]+\n$/) });
    });
  }
});
