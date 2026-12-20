// The note a chat continued with a summary carries (docs/spec/compaction.md, decision 11).
import { expect, test } from "bun:test";
import { CONTINUE_HEADER, continuationNote, LAST_REPLY_CHARS } from "../../src/compaction/continue.ts";

test("the note is the fixed header, the summary, then the last reply whole", () => {
  expect(continuationNote("What was done.", "Done: tests pass.")).toBe(`${CONTINUE_HEADER}\n\n[summary]\nWhat was done.\n\n[its last reply]\nDone: tests pass.`);
});

test("a last reply over the cap keeps its end, and says so", () => {
  const reply = `${"Q".repeat(100)}${"b".repeat(LAST_REPLY_CHARS)}`;
  const note = continuationNote("S", reply);
  expect(note.endsWith(`[its last reply, the final 8,000 characters]\n${"b".repeat(LAST_REPLY_CHARS)}`)).toBe(true);
  expect(note).not.toContain("Q");
});

test("a cut through an emoji leaves no half character", () => {
  const reply = `x😀${"b".repeat(LAST_REPLY_CHARS - 1)}`;
  const note = continuationNote("S", reply);
  expect(note.isWellFormed()).toBe(true);
});
