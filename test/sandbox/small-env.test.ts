// B-5 (docs/security/audit.md): a program desk starts outside the sandbox gets
// a small environment, never the key that bun loaded from ~/.env. Each test
// runs a stand-in program that reports its environment, with a secret set in
// this process.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInBrowser } from "../../src/cli/open.ts";
import { macHolders } from "../../src/http/client-process.ts";
import { inScreenSession, linuxWindow, macWindow } from "../../src/http/signin-dialog.ts";
import { smallEnv } from "../../src/sandbox/small-env.ts";
import { runCommand } from "../../src/service/index.ts";

const folder = realpathSync(mkdtempSync(join(tmpdir(), "desk-small-env-")));
const SECRETS = { ANTHROPIC_API_KEY: "sk-test-secret", DESK_HOME: "/tmp/desk-secret-home", LD_PRELOAD: "/tmp/evil.so" };
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [name, value] of Object.entries(SECRETS)) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
});
afterAll(() => {
  for (const name of Object.keys(SECRETS)) saved[name] === undefined ? delete process.env[name] : (process.env[name] = saved[name]);
  rmSync(folder, { recursive: true, force: true });
});

function fakeProgram(name: string, body: string): string {
  const path = join(folder, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}
function expectNoSecrets(report: string) {
  for (const value of Object.values(SECRETS)) expect(report).not.toContain(value);
  for (const name of Object.keys(SECRETS)) expect(report).not.toContain(`${name}=`);
}

test("smallEnv keeps a fixed PATH and the named variables, and nothing else", () => {
  const source = { PATH: "/work/node_modules/.bin", HOME: "/Users/a", DISPLAY: ":0", ANTHROPIC_API_KEY: "k", DESK_PORT: "1" };
  expect(smallEnv([], source)).toEqual({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: "/Users/a" });
  expect(smallEnv(["DISPLAY", "NOT_SET"], source)).toEqual({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: "/Users/a", DISPLAY: ":0" });
});

// macHolders reads libproc, which only exists on macOS.
test.skipIf(process.platform !== "darwin")("the lsof peer check gets no secrets", async () => {
  const lsof = fakeProgram("lsof", `[ -n "$ANTHROPIC_API_KEY$DESK_HOME$LD_PRELOAD" ] && exit 0\nprintf 'p42\\nu501\\nn127.0.0.1:5000->127.0.0.1:6000\\n'`);
  const holders = await macHolders(5000, 6000, lsof);
  expect(holders.map((holder) => holder.pid)).toEqual([42]);
});

test("launchctl and the sign-in windows get no secrets", async () => {
  const launchctl = fakeProgram("launchctl", `[ -n "$ANTHROPIC_API_KEY$DESK_HOME$LD_PRELOAD" ] && echo Leaked || echo Aqua`);
  expect(inScreenSession(launchctl)).toBe(true);

  const osascript = fakeProgram("osascript", `echo "code:$(env)"`);
  const mac = await macWindow({ port: 1, asker: "x" }, osascript).answer;
  expectNoSecrets((mac as { code: string }).code);

  fakeProgram("zenity", "env");
  const desktop = { ...process.env, DISPLAY: ":1", XDG_RUNTIME_DIR: "/run/user/1" };
  const folders = [folder];
  const answer = (await linuxWindow({ port: 1, asker: "x" }, desktop, folders).answer) as { code: string };
  expectNoSecrets(answer.code);
  expect(answer.code).toContain("DISPLAY=:1");
  expect(answer.code).toContain("XDG_RUNTIME_DIR=/run/user/1");
});

test("service commands and the browser opener get no secrets", async () => {
  const ran = runCommand(["/usr/bin/env"]);
  expect(ran.code).toBe(0);
  expectNoSecrets(ran.stdout);

  const reportFile = join(folder, "opener-env");
  const osascript = fakeProgram("opener", `env > "${reportFile}"`);
  const url = `http://127.0.0.1:4000/setup?code=${"a".repeat(64)}`;
  expect(await openInBrowser(url, "darwin", osascript)).toBe(true);
  expectNoSecrets(readFileSync(reportFile, "utf8"));
});
