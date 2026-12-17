import { afterAll, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCtx } from "../../src/types.ts";
import { editFileTool } from "../../src/tools/edit-file.ts";
import * as paths from "../../src/tools/paths.ts";
import { fileHash } from "../../src/tools/paths.ts";
import { readFileTool } from "../../src/tools/read_file.ts";
import { acceptShownChanges, remember } from "../../src/tools/write-file.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-edit-")));
const ws = join(base, "ws");
const outside = join(base, "outside");
mkdirSync(ws);
mkdirSync(outside);
writeFileSync(join(outside, "secret.txt"), "secret");
symlinkSync(outside, join(ws, "link-out"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

function ctx(): ToolCtx {
  return { workspace: ws, thread: "t", signal: new AbortController().signal, seen: new Map() };
}

// Writes a file and marks it as read, the way read_file would.
function seenFile(c: ToolCtx, name: string, content: string): string {
  const abs = join(ws, name);
  writeFileSync(abs, content);
  c.seen.set(abs, { hash: fileHash(content) });
  return abs;
}

function edit(c: ToolCtx, input: Record<string, unknown>) {
  return editFileTool.run(editFileTool.parse(input), c);
}

test("replaces a unique match, updates seen and shows a diff", async () => {
  const c = ctx();
  const abs = seenFile(c, "a.ts", "const a = 1;\nconst b = 2;\n");
  const result = await edit(c, { path: "a.ts", old_text: "b = 2", new_text: "b = $& + 3" });
  const after = "const a = 1;\nconst b = $& + 3;\n";
  expect(result.isError).toBeUndefined();
  expect(readFileSync(abs, "utf8")).toBe(after);
  expect(c.seen.get(abs)?.hash).toBe(fileHash(after));
  expect(result.display).toEqual({ type: "diff", path: "a.ts", before: "const a = 1;\nconst b = 2;\n", after, line: 1 });
});

test("an ambiguous edit is refused with isError", async () => {
  const c = ctx();
  const abs = seenFile(c, "twice.ts", "x();\nx();\n");
  const result = await edit(c, { path: "twice.ts", old_text: "x();", new_text: "y();" });
  expect(result.isError).toBe(true);
  expect(result.output).toContain("matches 2 places");
  expect(readFileSync(abs, "utf8")).toBe("x();\nx();\n");
});

test("replace_all changes every occurrence", async () => {
  const c = ctx();
  const abs = seenFile(c, "all.ts", "x();\nx();\n");
  const result = await edit(c, { path: "all.ts", old_text: "x();", new_text: "y();", replace_all: true });
  expect(result.output).toStartWith("Edited all.ts: replaced 2 occurrence(s)\n");
  expect(readFileSync(abs, "utf8")).toBe("y();\ny();\n");
});

test("a stale edit is refused with isError", async () => {
  const c = ctx();
  const abs = seenFile(c, "stale.ts", "v1");
  writeFileSync(abs, "v2");
  const result = await edit(c, { path: "stale.ts", old_text: "v2", new_text: "v3" });
  expect(result).toEqual({ output: "stale.ts: read it first, it changed since you saw it", isError: true });
  expect(readFileSync(abs, "utf8")).toBe("v2");
});

test("an unread file is refused", async () => {
  writeFileSync(join(ws, "unread.ts"), "hello");
  const result = await edit(ctx(), { path: "unread.ts", old_text: "hello", new_text: "bye" });
  expect(result.isError).toBe(true);
});

test("no match reports near misses without guessing", async () => {
  const c = ctx();
  seenFile(c, "indent.ts", "function f() {\n    return 1;\n}\n");
  const result = await edit(c, { path: "indent.ts", old_text: "return 1;  \n}", new_text: "return 2;\n}" });
  expect(result.isError).toBe(true);
  expect(result.output).toContain("2 lines match a line of it");
  expect(readFileSync(join(ws, "indent.ts"), "utf8")).toContain("return 1;");
});

test("a file that is not valid UTF-8 is refused and left unchanged", async () => {
  const c = ctx();
  const abs = join(ws, "latin1.txt");
  const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x78, 0x3d, 0x31, 0x0a]);
  writeFileSync(abs, bytes);
  c.seen.set(abs, { hash: fileHash(bytes) });
  const result = await edit(c, { path: "latin1.txt", old_text: "x=1", new_text: "x=2" });
  expect(result).toEqual({ output: "latin1.txt is not valid UTF-8; edit_file can't change it safely", isError: true });
  expect(readFileSync(abs).equals(bytes)).toBe(true);
});

test("a UTF-8 BOM survives an edit", async () => {
  const c = ctx();
  const abs = seenFile(c, "bom.txt", "﻿x=1\n");
  await edit(c, { path: "bom.txt", old_text: "x=1", new_text: "x=2" });
  expect(readFileSync(abs).subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
});

test("a missing file is refused", async () => {
  const result = await edit(ctx(), { path: "nope.ts", old_text: "a", new_text: "b" });
  expect(result).toEqual({ output: "nope.ts does not exist; use write_file to create it", isError: true });
});

test("escapes are refused without throwing", async () => {
  for (const path of ["../outside/secret.txt", join(outside, "secret.txt"), "link-out/secret.txt"]) {
    const result = await edit(ctx(), { path, old_text: "secret", new_text: "leaked" });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("outside the workspace");
  }
  expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("secret");
});

test("parse refuses an empty old_text", () => {
  expect(() => editFileTool.parse({ path: "a.ts", old_text: "", new_text: "x" })).toThrow(/old_text/);
});

test("a large edit skips the diff display", async () => {
  const c = ctx();
  seenFile(c, "big.txt", "start\nend");
  const result = await edit(c, { path: "big.txt", old_text: "end", new_text: "x".repeat(250 * 1024) });
  expect(result.isError).toBeUndefined();
  expect(result.display).toBeUndefined();
});

test("a multi-line edit on a CRLF file keeps every CRLF", async () => {
  const c = ctx();
  const abs = seenFile(c, "crlf.txt", "one\r\ntwo\r\nthree\r\n");
  const result = await edit(c, { path: "crlf.txt", old_text: "one\ntwo", new_text: "uno\ndos\nmas" });
  expect(result.isError).toBeUndefined();
  expect(readFileSync(abs, "utf8")).toBe("uno\r\ndos\r\nmas\r\nthree\r\n");
});

test("a file with mixed line endings matches raw bytes and says so on a miss", async () => {
  const c = ctx();
  seenFile(c, "mixed.txt", "one\r\ntwo\nthree\n");
  const result = await edit(c, { path: "mixed.txt", old_text: "one\ntwo", new_text: "x" });
  expect(result.isError).toBe(true);
  expect(result.output).toStartWith("old_text was not found in mixed.txt.");
  expect(result.output).toContain("This file mixes CRLF and LF line endings.");
});

test("pasted line numbers are removed when they check out, from new_text too", async () => {
  const c = ctx();
  const abs = seenFile(c, "num.ts", "a\nb\nc\nd\n");
  const result = await edit(c, { path: "num.ts", old_text: "2\tb\n3\tc", new_text: "2\tB\n3\tC" });
  expect(result.output).toStartWith("Edited num.ts: replaced 1 occurrence(s)\nRemoved read_file line numbers from old_text before matching.\n");
  expect(readFileSync(abs, "utf8")).toBe("a\nB\nC\nd\n");
});

test("pasted line numbers that don't match the file's lines are refused", async () => {
  const c = ctx();
  const abs = seenFile(c, "wrong.ts", "a\nb\nc\nd\n");
  for (const old_text of ["3\tb\n4\tc", "2\tb\n4\tc"]) {
    const result = await edit(c, { path: "wrong.ts", old_text, new_text: "x" });
    expect(result.output).toStartWith("old_text was not found in wrong.ts.");
  }
  expect(readFileSync(abs, "utf8")).toBe("a\nb\nc\nd\n");
});

test("a numbered new_text keeps its numbers when old_text had none", async () => {
  const c = ctx();
  const abs = seenFile(c, "plain.ts", "a\nb\n");
  await edit(c, { path: "plain.ts", old_text: "b", new_text: "2\tb" });
  expect(readFileSync(abs, "utf8")).toBe("a\n2\tb\n");
});

test("TSV rows that start with a number and a tab are matched as they are", async () => {
  const c = ctx();
  const abs = seenFile(c, "data.tsv", "1\tone\n2\ttwo\none\ntwo\n");
  await edit(c, { path: "data.tsv", old_text: "1\tone\n2\ttwo", new_text: "1\tuno\n2\tdos" });
  expect(readFileSync(abs, "utf8")).toBe("1\tuno\n2\tdos\none\ntwo\n");
});

test("an empty file and a no-op edit each get their own refusal", async () => {
  const c = ctx();
  seenFile(c, "empty.ts", "");
  expect((await edit(c, { path: "empty.ts", old_text: "a", new_text: "b" })).output).toBe("empty.ts is empty; use write_file");
  const same = await edit(c, { path: "empty.ts", old_text: "a", new_text: "a" });
  expect(same).toEqual({ output: "old_text and new_text are the same, so the edit would change nothing.", isError: true });
});

test("the third identical refused edit in a row says to stop and re-read", async () => {
  const c = { ...ctx(), thread: "t-repeat" };
  seenFile(c, "repeat.ts", "a\n");
  const input = { path: "repeat.ts", old_text: "zzz", new_text: "y" };
  const outputs = [];
  for (let i = 0; i < 3; i++) outputs.push((await edit(c, input)).output);
  expect(outputs[1]).not.toContain("stop and re-read");
  expect(outputs[2]).toEndWith("This is the third identical refused edit in a row: stop and re-read the file.");
  await edit(c, { ...input, old_text: "a" });
  expect((await edit(c, input)).output).not.toContain("stop and re-read");
});

test("a miss shows the closest lines, numbered, and notes tabs against spaces", async () => {
  const c = ctx();
  seenFile(c, "tabs.ts", "a();\nfunction f() {\n\treturn 1;\n}\nb();\n");
  const result = await edit(c, { path: "tabs.ts", old_text: "function f() {\n  return 1;\n}", new_text: "x" });
  expect(result.output).toStartWith("old_text was not found in tabs.ts.");
  expect(result.output).toContain("old_text indents with spaces where the file uses tabs.");
  expect(result.output).toContain("The closest lines are:\n2\tfunction f() {\n3\t\treturn 1;\n4\t}\n");
});

test("a miss whose new_text is already there says the edit may be applied", async () => {
  const c = ctx();
  seenFile(c, "done.ts", "a\nb = 2\n");
  const result = await edit(c, { path: "done.ts", old_text: "b = 1", new_text: "b = 2" });
  expect(result.output).toContain("new_text already appears at line 2; the edit may already be applied.");
});

test("an ambiguous edit lists where each match starts, and line picks one", async () => {
  const c = ctx();
  const abs = seenFile(c, "blocks.ts", "if (a) {\n  go();\n}\nif (a) {\n  go();\n}\n");
  const input = { path: "blocks.ts", old_text: "if (a) {\n  go();", new_text: "if (a) {\n  stop();" };
  const refused = await edit(c, input);
  expect(refused.output).toStartWith("old_text matches 2 places in blocks.ts, starting at lines 1, 4. Set line to pick one");
  const wrong = await edit(c, { ...input, line: 3 });
  expect(wrong.output).toContain("None starts at line 3.");
  const result = await edit(c, { ...input, line: 4 });
  expect(result.output).toStartWith("Edited blocks.ts: replaced 1 occurrence(s)\n");
  expect(readFileSync(abs, "utf8")).toBe("if (a) {\n  go();\n}\nif (a) {\n  stop();\n}\n");
});

test("a wrong line on a unique match still applies, with a note", async () => {
  const c = ctx();
  const abs = seenFile(c, "unique.ts", "a\nb\nc\n");
  const result = await edit(c, { path: "unique.ts", old_text: "c", new_text: "C", line: 1 });
  expect(result.output).toStartWith("Edited unique.ts: replaced 1 occurrence(s)\nline 1 was given, but the only match starts at line 3.\n");
  expect(readFileSync(abs, "utf8")).toBe("a\nb\nC\n");
});

// Writes a file and reads it with read_file, so seen keeps its text.
async function readFile(c: ToolCtx, name: string, content: string): Promise<string> {
  writeFileSync(join(ws, name), content);
  await readFileTool.run({ path: name }, c);
  return join(ws, name);
}

test("a stale refusal shows a small change, and the next turn's edit needs no read", async () => {
  const c = ctx();
  const abs = await readFile(c, "grow.ts", "a\nb\n");
  appendFileSync(abs, "x\n");
  const refused = await edit(c, { path: "grow.ts", old_text: "b", new_text: "B" });
  expect(refused.isError).toBe(true);
  expect(refused.output).toBe(
    "grow.ts changed since you read it, so this change was not made. Lines 3-3 now read (new, after line 2):\n3\tx\nThe rest is as you saw it.",
  );
  expect((await edit(c, { path: "grow.ts", old_text: "b", new_text: "B" })).isError).toBe(true);
  acceptShownChanges(c.seen);
  expect((await edit(c, { path: "grow.ts", old_text: "b", new_text: "B" })).isError).toBeUndefined();
  expect(readFileSync(abs, "utf8")).toBe("a\nB\nx\n");
});

test("a change over 60 lines still says read it first", async () => {
  const c = ctx();
  const abs = await readFile(c, "many.ts", "top\nend\n");
  writeFileSync(abs, `top\n${"new\n".repeat(61)}end\n`);
  const refused = await edit(c, { path: "many.ts", old_text: "top", new_text: "TOP" });
  expect(refused.output).toBe("many.ts: read it first, it changed since you saw it");
});

test("past 16 MB of kept text the oldest is dropped, and its refusal falls back", async () => {
  const c = ctx();
  const abs = await readFile(c, "old.ts", "a\n");
  for (let i = 0; i < 64; i++) remember(c.seen, join(ws, `fake-${i}`), "h", "z".repeat(256 * 1024));
  expect(c.seen.get(abs)?.text).toBeUndefined();
  expect(c.seen.get(join(ws, "fake-63"))?.text).toBeDefined();
  writeFileSync(abs, "a\nb\n");
  expect((await edit(c, { path: "old.ts", old_text: "a", new_text: "A" })).output).toBe("old.ts: read it first, it changed since you saw it");
});

test("a 2 MB edit reads and hashes the file once", async () => {
  const c = ctx();
  seenFile(c, "two-mb.txt", `${"x".repeat(2 * 1024 * 1024)}\nend\n`);
  const reads = spyOn(paths, "readChecked");
  const hashes = spyOn(paths, "fileHash");
  try {
    await edit(c, { path: "two-mb.txt", old_text: "end", new_text: "fin" });
    expect(reads).toHaveBeenCalledTimes(1);
    expect(hashes).toHaveBeenCalledTimes(2);
  } finally {
    reads.mockRestore();
    hashes.mockRestore();
  }
});

test("overlapping matches count as separate places, and line picks one", async () => {
  const c = ctx();
  const abs = seenFile(c, "overlap.txt", "x\nx\nx\n");
  const input = { path: "overlap.txt", old_text: "x\nx\n", new_text: "Y\nY\n" };
  const ambiguous = await edit(c, input);
  expect(ambiguous.output).toStartWith("old_text matches 2 places in overlap.txt, starting at lines 1, 2.");
  const picked = await edit(c, { ...input, line: 2 });
  expect(picked.output).toStartWith("Edited overlap.txt: replaced 1 occurrence(s)\n");
  expect(readFileSync(abs, "utf8")).toBe("x\nY\nY\n");
});

test("replace_all counts the replacements it makes, not overlapping matches", async () => {
  const c = ctx();
  const abs = seenFile(c, "overlap-all.txt", "x\nx\nx\n");
  const result = await edit(c, { path: "overlap-all.txt", old_text: "x\nx\n", new_text: "Y\n", replace_all: true });
  expect(result.output).toStartWith("Edited overlap-all.txt: replaced 1 occurrence(s)\n");
  expect(readFileSync(abs, "utf8")).toBe("Y\nx\n");
});

test("three edits given out of order apply in one write and one diff", async () => {
  const c = ctx();
  const before = "a = 1\nb = 2\nc = 3\nd = 4\n";
  const abs = seenFile(c, "multi.ts", before);
  const writes = spyOn(paths, "writeChecked");
  const edits = [
    { old_text: "d = 4", new_text: "d = 40" },
    { old_text: "a = 1", new_text: "a = 10\nz = 0" },
    { old_text: "b = 2\n", new_text: "" },
  ];
  try {
    const result = await edit(c, { path: "multi.ts", edits });
    const after = "a = 10\nz = 0\nc = 3\nd = 40\n";
    expect(result.output).toBe("Edited multi.ts (3 edits): replaced 3 occurrence(s)\n1\ta = 10\n2\tz = 0\n3\tc = 3\n4\td = 40");
    expect(readFileSync(abs, "utf8")).toBe(after);
    expect(result.display).toEqual({ type: "diff", path: "multi.ts", before, after, line: 1 });
    expect(writes).toHaveBeenCalledTimes(1);
  } finally {
    writes.mockRestore();
  }
});

test("overlapping edits write nothing and are named", async () => {
  const c = ctx();
  const abs = seenFile(c, "clash.ts", "a\nb\nc\n");
  const edits = [{ old_text: "c", new_text: "C" }, { old_text: "a\nb", new_text: "x" }, { old_text: "b\nc", new_text: "y" }];
  const result = await edit(c, { path: "clash.ts", edits });
  expect(result).toEqual({ output: "Edits 2 and 3 overlap in clash.ts at line 2, so nothing was written. Make them one edit.", isError: true });
  expect(readFileSync(abs, "utf8")).toBe("a\nb\nc\n");
});

test("a missing edit writes nothing, names the edit and says which would have applied", async () => {
  const c = ctx();
  const abs = seenFile(c, "partial.ts", "a\nb\nc\n");
  const edits = [{ old_text: "a", new_text: "A" }, { old_text: "zzz", new_text: "Z" }, { old_text: "c", new_text: "C" }];
  const result = await edit(c, { path: "partial.ts", edits });
  expect(result.isError).toBe(true);
  expect(result.output).toStartWith("Edit 2 of 3: old_text was not found in partial.ts.");
  expect(result.output).toEndWith("\nNothing was written. Edits 1, 3 would have applied.");
  expect(readFileSync(abs, "utf8")).toBe("a\nb\nc\n");
  const same = await edit(c, { path: "partial.ts", edits: [edits[0], { old_text: "b", new_text: "b" }] });
  expect(same.output).toBe("Edit 2 of 2: old_text and new_text are the same, so the edit would change nothing.");
});

test("a missing edit beside two overlapping ones says they overlap, not that they would apply", async () => {
  const c = ctx();
  const abs = seenFile(c, "both.ts", "a\nb\nc\n");
  const edits = [{ old_text: "a\nb", new_text: "x" }, { old_text: "zzz", new_text: "Z" }, { old_text: "b\nc", new_text: "y" }];
  const result = await edit(c, { path: "both.ts", edits });
  expect(result.output).toStartWith("Edit 2 of 3: old_text was not found in both.ts.");
  expect(result.output).toEndWith("\nNothing was written. Edits 1 and 3 also overlap at line 2.");
  expect(readFileSync(abs, "utf8")).toBe("a\nb\nc\n");
});

test("edits together with old_text, or neither, is invalid input", () => {
  const edits = [{ old_text: "a", new_text: "b" }];
  expect(() => editFileTool.parse({ path: "a.ts", old_text: "a", new_text: "b", edits })).toThrow("not both");
  expect(() => editFileTool.parse({ path: "a.ts", line: 2, edits })).toThrow("not both");
  expect(() => editFileTool.parse({ path: "a.ts" })).toThrow("old_text and new_text are required");
  expect(() => editFileTool.parse({ path: "a.ts", edits: [] })).toThrow(/edits/);
  expect(editFileTool.parse({ path: "a.ts", edits })).toEqual({ path: "a.ts", edits });
});

test("line numbers, CRLF, line and replace_all work in each edit", async () => {
  const c = ctx();
  const abs = seenFile(c, "each.txt", "x\r\none\r\ntwo\r\nx\r\nx\r\n");
  const edits = [
    { old_text: "2\tone\n3\ttwo", new_text: "2\tuno\n3\tdos" },
    { old_text: "x", new_text: "X", line: 4 },
    { old_text: "x\r\n", new_text: "", replace_all: false, line: 5 },
  ];
  const result = await edit(c, { path: "each.txt", edits });
  expect(result.output).toStartWith("Edited each.txt (3 edits): replaced 3 occurrence(s)\nEdit 1: Removed read_file line numbers from old_text before matching.\n");
  expect(readFileSync(abs, "utf8")).toBe("x\r\nuno\r\ndos\r\nX\r\n");
});

test("the result shows the changed lines at the numbers a fresh read_file gives", async () => {
  const c = ctx();
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  seenFile(c, "snippet.ts", `${lines.join("\n")}\n`);
  const edits = [
    { old_text: "line 5\n", new_text: "five\nfive and a half\n" },
    { old_text: "line 20\nline 21\n", new_text: "" },
    { old_text: "line 7", new_text: "seven" },
  ];
  const result = await edit(c, { path: "snippet.ts", edits });
  const [header, ...rows] = result.output.split("\n");
  expect(header).toBe("Edited snippet.ts (3 edits): replaced 3 occurrence(s)");
  expect(rows).toEqual([
    "3\tline 3", "4\tline 4", "5\tfive", "6\tfive and a half", "7\tline 6", "8\tseven", "9\tline 8", "10\tline 9",
    "...",
    "19\tline 18", "20\tline 19", "21\tline 22", "22\tline 23", "23\tline 24",
  ]);
  const read = (await readFileTool.run({ path: "snippet.ts" }, c)).output.split("\n");
  for (const row of rows.filter((row) => row !== "...")) expect(read).toContain(row);
});

test("a replace_all touching 30 places shows at most 40 lines and counts the rest", async () => {
  const c = ctx();
  seenFile(c, "many-places.ts", "pad\npad\nx\n".repeat(30));
  const result = await edit(c, { path: "many-places.ts", old_text: "x\n", new_text: "a\nb\nc\nd\ne\nf\n", replace_all: true });
  const numbered = result.output.split("\n").filter((row) => /^\d+\t/.test(row));
  // Regions of 10, 8, 8 and 8 lines, since neighbours share their context; a fifth would pass 40.
  expect(numbered).toHaveLength(34);
  expect(result.output).toEndWith("\n(… 26 more changes)");
});

test("a change longer than 40 lines is cut, and long lines are clipped", async () => {
  const c = ctx();
  seenFile(c, "long.ts", "top\nend\n");
  const newText = `${"y".repeat(2500)}\n${"z\n".repeat(59)}`;
  const result = await edit(c, { path: "long.ts", old_text: "top\n", new_text: newText });
  const rows = result.output.split("\n");
  expect(rows[1]).toBe(`1\t${"y".repeat(2000)}… [500 more characters on this line]`);
  expect(rows.at(-2)).toBe("40\tz");
  expect(rows.at(-1)).toBe("(… lines 41-61 not shown)");
});
