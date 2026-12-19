// The host's file check run where the host runs: inside the browser's sandbox,
// where on macOS the home folder can't be listed. No Chromium is needed.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserPolicy, defaultPolicy, sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-host-sandboxed-")));
const home = join(base, "home");
const ws = join(base, "ws");
const savedHome = process.env.HOME;
let tmp = "";
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test.skipIf(noSandbox)("inside the browser's sandbox the host opens workspace files and refuses .env files and paths outside", async () => {
  mkdirSync(home);
  mkdirSync(ws);
  process.env.HOME = home;
  tmp = threadTempDir(`t-host-sandboxed-${process.pid}`);
  writeFileSync(join(ws, "index.html"), "<h1>hi</h1>");
  writeFileSync(join(ws, ".env"), "SECRET=1");
  symlinkSync("/etc/hosts", join(ws, "hosts"));
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "fixtures/file-check.ts")], outdir: join(ws, "bundle"), target: "bun" });
  expect(built.success).toBe(true);

  const paths = [join(ws, "index.html"), join(ws, ".env"), join(ws, "hosts"), "/etc/hosts"];
  const argv = [process.execPath, "--no-env-file", join(ws, "bundle", "file-check.js"), ws, ...paths];
  const policy = browserPolicy(defaultPolicy(ws, tmp, false), []);
  const child = sandboxedSpawn(argv, policy, { cwd: ws, env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: tmp } });
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  await new Promise((resolve) => child.once("close", resolve));

  const [index, env, link, outside] = JSON.parse(output) as string[];
  expect(index).toBe("allowed");
  expect(env).toContain("is a .env file");
  expect(link).toContain("is outside the workspace");
  expect(outside).toContain("is outside the workspace");
}, 30_000);
