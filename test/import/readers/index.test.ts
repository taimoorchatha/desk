import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinReaders } from "../../../src/import/readers/index.ts";

test("every reader has its own id, and none finds anything in an empty home", () => {
  const home = mkdtempSync(join(tmpdir(), "desk-readers-home-"));
  try {
    const ids = builtinReaders.map((reader) => reader.id);
    expect(ids).toEqual(["claude-code", "codex", "pi", "oh-my-pi", "kiro", "chatgpt", "desk-import"]);
    expect(builtinReaders.map((reader) => reader.find(home, {}))).toEqual(ids.map(() => undefined));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
