import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { skipWithoutSandbox } from "./required.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "desk-required-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// A sandbox test file in miniature, with the sandbox faked as missing.
const fixture = join(dir, "fake.test.ts");
writeFileSync(
  fixture,
  `import { describe, test } from "bun:test";
import { skipWithoutSandbox } from ${JSON.stringify(join(import.meta.dir, "required.ts"))};
describe.skipIf(skipWithoutSandbox(false))("sandboxed", () => test("runs", () => {}));
`,
);

function runFixture(require: "0" | "1") {
  const env = { ...process.env, DESK_REQUIRE_SANDBOX: require };
  const result = Bun.spawnSync([process.execPath, "test", fixture], { cwd: dir, env, stderr: "pipe", stdout: "pipe" });
  return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
}

test("a missing sandbox skips the file unless one is required", () => {
  const skipped = runFixture("0");
  expect(skipped.code).toBe(0);
  expect(skipped.output).toContain("1 skip");
  const failed = runFixture("1");
  expect(failed.code).not.toBe(0);
  expect(failed.output).toContain("sandbox required but unavailable");
});

test("an available sandbox never skips", () => {
  expect(skipWithoutSandbox(true)).toBe(false);
});

// A sandbox test run against a data folder whose switch is off would run its commands unconfined.
test("a sandbox turned off fails the test instead of running it unconfined", () => {
  const saved = { home: config.home, unsandboxed: config.unsandboxed };
  const home = join(dir, "desk-home");
  mkdirSync(home);
  try {
    Object.assign(config, { home, unsandboxed: false });
    writeFileSync(join(home, "permissions.json"), JSON.stringify({ rules: [], sandbox: { on: false } }));
    expect(() => skipWithoutSandbox(true)).toThrow(`the sandbox is off in ${join(home, "permissions.json")}`);
    writeFileSync(join(home, "permissions.json"), JSON.stringify({ rules: [] }));
    expect(skipWithoutSandbox(true)).toBe(false);
    config.unsandboxed = true;
    expect(() => skipWithoutSandbox(true)).toThrow("DESK_UNSANDBOXED=1 is set");
  } finally {
    Object.assign(config, saved);
  }
});
