import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
