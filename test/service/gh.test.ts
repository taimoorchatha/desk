import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGh } from "../../src/service/gh.ts";

const folder = mkdtempSync(join(tmpdir(), "desk-planted-gh-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

// As bun run puts a workspace's node_modules/.bin first on desk's PATH.
test("a gh planted first on desk's PATH is never run", () => {
  const marker = join(folder, "ran");
  writeFileSync(join(folder, "gh"), `#!/bin/sh\necho planted > ${marker}\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${folder}:${path}`;
  try {
    runGh(["--version"]);
  } finally {
    process.env.PATH = path;
  }
  expect(existsSync(marker)).toBe(false);
});
