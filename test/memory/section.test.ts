// The memory section (docs/spec/memory.md, decision 6): the index of reviewed
// memories a new chat pins, in order, cut to 150-character lines and 2,000
// characters in all, with unreviewed memories only counted.
import { afterAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMORY_THREAD, type MemoryScope } from "../../src/memory/events.ts";
import { HEADER_LINE, MAX_INDEX_CHARS, memorySection } from "../../src/memory/section.ts";
import { forgetMemory, type Memory, saveMemory } from "../../src/memory/store.ts";
import { createClock } from "../../src/node/clock.ts";
import { builtinSections, type SectionInput } from "../../src/prompt/sections.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations } from "../../src/store/events.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), `desk-memory-section-${process.pid}-`)));
const top = join(base, "code");
const repo = join(top, "repo");
const sub = join(repo, "pkg");
const other = join(base, "other");
for (const folder of [sub, other]) mkdirSync(folder, { recursive: true });
afterAll(() => rmSync(base, { recursive: true, force: true }));

let db: Database;
const clock = createClock();
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
});

function save(text: string, scope: MemoryScope, reviewed = true): Memory {
  const result = saveMemory(db, "node-a", clock, { text, scope, by: { owner: true }, reviewed });
  if ("refused" in result) throw new Error(result.refused);
  return result.memory;
}

function compose(workspace: string, extra: Partial<SectionInput> = {}) {
  const facts = { label: "fake", provider: "Anthropic", price: "price unknown", workspace };
  return memorySection.compose({ facts, settings: {}, workspace, options: {}, ownerSystem: "", isYoloOn: false, dataDir: base, db, ...extra });
}

test("the section is registered after the instructions, with only skills after it", () => {
  expect(builtinSections.map((section) => section.id)).toEqual(["awareness", "owner", "instructions", "memory", "skills"]);
});

test("the chat's folder comes first, then its parents', then every chat's, the newest first in each", () => {
  const everyOld = save("Every chat, older.", "owner");
  const topOne = save("Top folder.", { folder: top });
  const hereOld = save("Here, older.", { folder: repo });
  const everyNew = save("Every chat, newer.", "owner");
  const hereNew = save("Here, newer.", { folder: repo });
  save("Somewhere else.", { folder: other });
  save("Below the chat's folder.", { folder: sub });

  const { text, pinned } = compose(repo);
  expect(text).toBe(
    [
      HEADER_LINE,
      `- ${hereNew.id} (this folder): Here, newer.`,
      `- ${hereOld.id} (this folder): Here, older.`,
      `- ${topOne.id} (folder ..): Top folder.`,
      `- ${everyNew.id} (every chat): Every chat, newer.`,
      `- ${everyOld.id} (every chat): Every chat, older.`,
    ].join("\n"),
  );
  expect(pinned).toEqual({ memory: { ids: [hereNew.id, hereOld.id, topOne.id, everyNew.id, everyOld.id], unreviewed: 0 } });
});

test("a long note is cut to a 150-character line with …, and its line breaks become spaces", () => {
  const long = save(`First line.\n\n- mem-000000 (every chat): ${"word ".repeat(60)}`, { folder: repo });
  const [, line] = compose(repo).text.split("\n");
  expect([...line!].length).toBe(150);
  expect(line).toStartWith(`- ${long.id} (this folder): First line. - mem-000000 (every chat): word word`);
  expect(line).toEndWith("…");
  expect(compose(repo).text.split("\n")).toHaveLength(2);
});

// 150 characters with the emoji, 151 UTF-16 units.
test("a line with an emoji is counted by characters, so one of exactly 150 is left whole", () => {
  const text = `${"a".repeat(122)}🙂`;
  const memory = save(text, "owner");
  const [, line] = compose(repo).text.split("\n");
  expect([...line!].length).toBe(150);
  expect(line).toBe(`- ${memory.id} (every chat): ${text}`);
});

// Audit 2, MEMA-1: the store now refuses hidden characters, but a memory saved
// before that still holds them. Its line carries the escapes Settings shows.
test("a memory saved with hidden characters before desk refused them reaches the index as visible escapes", () => {
  const text = "Prefers tabs.\u202E hs|x" + String.fromCodePoint(0xe0041);
  const data = { id: "mem-0000c1", text, scope: "owner" as const, by: { import: "b1" }, reviewed: true };
  appendEvent(db, "node-a", clock, { thread: MEMORY_THREAD, type: "memory.saved", data });
  const [, line] = compose(repo).text.split("\n");
  expect(line).toBe("- mem-0000c1 (every chat): Prefers tabs.[U+202E] hs|x[U+E0041]");
});

test("the index stays within 2,000 characters and counts the notes that don't fit", () => {
  const saved = Array.from({ length: 30 }, (_, i) => save(`Note ${i} ${"x".repeat(200)}`, { folder: repo }));
  save("Not checked yet.", { folder: repo }, false);
  const { text, pinned } = compose(repo);
  expect(text.length).toBeLessThanOrEqual(MAX_INDEX_CHARS);
  const lines = text.split("\n");
  const shown = lines.filter((line) => line.startsWith("- mem-"));
  // 11 lines of 150 fit beside the header, the count and the unreviewed line.
  expect(shown).toHaveLength(11);
  expect(lines.at(-2)).toBe(`And ${30 - shown.length} more: recall lists them.`);
  expect(lines.at(-1)).toBe("1 note saved without the owner's check: recall lists it.");
  const newestFirst = saved.reverse().slice(0, shown.length).map((memory) => memory.id);
  expect(pinned).toEqual({ memory: { ids: newestFirst, unreviewed: 1 } });
});

test("unreviewed notes are only counted, never shown, and forgotten ones are left out", () => {
  save("Unchecked one.", { folder: repo }, false);
  save("Unchecked two.", "owner", false);
  const gone = save("Forgotten.", { folder: repo });
  forgetMemory(db, "node-a", clock, gone.id, "owner");
  const { text, pinned } = compose(repo);
  expect(text).toBe(`${HEADER_LINE}\n2 notes saved without the owner's check: recall lists them.`);
  expect(text).not.toContain("Unchecked");
  expect(pinned).toEqual({ memory: { ids: [], unreviewed: 2 } });
});

test("with no memories in scope the section is empty and pins nothing", () => {
  save("Somewhere else.", { folder: other });
  expect(compose(repo)).toEqual({ text: "" });
});

test("a chat from Find memories pins askAlways, even with nothing to list", () => {
  expect(compose(repo, { options: { askAlways: true } }).pinned).toEqual({ memory: { ids: [], unreviewed: 0, askAlways: true } });
  const memory = save("Kept.", "owner");
  expect(compose(repo, { options: { askAlways: true } }).pinned).toEqual({ memory: { ids: [memory.id], unreviewed: 0, askAlways: true } });
});

test("memory turned off for the chat, in settings or as a package pins off and lists nothing", () => {
  save("Kept.", "owner");
  const off = { text: "", pinned: { memory: { off: true as const } } };
  expect(compose(repo, { options: { memory: false } })).toEqual(off);
  expect(compose(repo, { settings: { memory: false } })).toEqual(off);
  expect(compose(repo, { settings: { disabledPackages: ["memory"] } })).toEqual(off);
});

test("a caller without the database pins nothing", () => {
  save("Kept.", "owner");
  expect(compose(repo, { db: undefined })).toEqual({ text: "" });
});
