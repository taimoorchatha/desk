import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCtx } from "../../src/types.ts";
import { editFileTool } from "../../src/tools/edit-file.ts";
import { fileHash } from "../../src/tools/paths.ts";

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
  c.seen.set(abs, fileHash(content));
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
  expect(c.seen.get(abs)).toBe(fileHash(after));
  expect(result.display).toEqual({ type: "diff", path: "a.ts", before: "const a = 1;\nconst b = 2;\n", after });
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
  expect(result.output).toBe("Edited all.ts: replaced 2 occurrence(s)");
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
  c.seen.set(abs, fileHash(bytes));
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
  seenFile(c, "big.txt", `${"x".repeat(150 * 1024)}\nend`);
  const result = await edit(c, { path: "big.txt", old_text: "end", new_text: "fin" });
  expect(result.isError).toBeUndefined();
  expect(result.display).toBeUndefined();
});
