// settings.json's compaction block (docs/spec/compaction.md, decision 13).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSettings } from "../../src/settings/file.ts";

let home: string;
let file: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "desk-compaction-settings-"));
  file = join(home, "settings.json");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const read = (compaction: unknown) => {
  writeFileSync(file, JSON.stringify({ compaction }));
  return readSettings(file);
};

test("every field of the spec's example is read as written", () => {
  const compaction = { auto: false, at: 0.8, maxTokens: 400_000, prepareAt: 0.7, pauseAfterUndo: true, flavour: "summary", instructions: "keep paths", windows: { "qwen3-coder:30b": 131072 } };
  expect(read(compaction)).toEqual({ settings: { compaction } });
});

test("a flavour desk doesn't have is kept, so the file outlives a removed flavour", () => {
  expect(read({ flavour: "observational" }).settings).toEqual({ compaction: { flavour: "observational" } });
});

test("a share, a ceiling or a window out of range is refused with the field named", () => {
  const refused = [{ at: 0.99 }, { at: 0.4 }, { prepareAt: 1 }, { maxTokens: 10_000 }, { maxTokens: 50_000.5 }, { windows: { local: 0 } }, { pauseAfterUndo: "yes" }, { flavour: "" }, { instructions: "x".repeat(8_001) }];
  for (const compaction of refused) {
    const { settings, problem } = read(compaction);
    expect(settings).toEqual({});
    expect(problem).toContain(`compaction.${Object.keys(compaction)[0]}`);
  }
});

test("the bounds themselves are allowed", () => {
  expect(read({ at: 0.5, prepareAt: 0.95, maxTokens: 50_000 }).problem).toBeUndefined();
  expect(read({ at: 0.95, prepareAt: 0.5 }).problem).toBeUndefined();
  expect(read({ instructions: "x".repeat(8_000) }).problem).toBeUndefined();
});
