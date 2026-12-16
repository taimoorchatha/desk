import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileHash } from "../../src/tools/paths.ts";
import { readFileTool } from "../../src/tools/read_file.ts";
import { runTool } from "../../src/tools/registry.ts";
import type { ToolCtx } from "../../src/types.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-read-")));
const ws = join(base, "ws");
mkdirSync(join(ws, "src"), { recursive: true });
mkdirSync(join(base, "outside"));
writeFileSync(join(base, "outside", "secret"), "s");
writeFileSync(join(ws, "src", "a.ts"), "one\ntwo\nthree\n");
symlinkSync(join(base, "outside"), join(ws, "link-out"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

function newCtx(): ToolCtx {
  return { workspace: ws, thread: "t1", signal: new AbortController().signal, seen: new Map() };
}

function read(input: unknown, ctx = newCtx()) {
  return runTool([readFileTool], { name: "read_file", input }, ctx);
}

test("returns numbered lines and records the file in seen", async () => {
  const ctx = newCtx();
  expect(await read({ path: "src/a.ts" }, ctx)).toEqual({ status: "completed", output: "1\tone\n2\ttwo\n3\tthree" });
  const path = join(ws, "src", "a.ts");
  expect(ctx.seen.get(path)).toBe(fileHash("one\ntwo\nthree\n"));
});

test("offset and limit read part of the file and say so", async () => {
  const result = await read({ path: "src/a.ts", offset: 2, limit: 1 });
  expect(result.output).toBe("2\ttwo\n(lines 2-2 of 3; use offset to read more)");
  expect((await read({ path: "src/a.ts", offset: 9 })).status).toBe("error");
});

test("escapes are refused", async () => {
  for (const path of ["../outside/secret", join(base, "outside", "secret"), "link-out/secret", "src/../../outside/secret"]) {
    const result = await read({ path });
    expect(result.status).toBe("error");
    expect(result.output).toContain("outside the workspace");
  }
});

test("a FIFO or a folder is refused without blocking", async () => {
  execFileSync("mkfifo", [join(ws, "pipe")]);
  const result = await read({ path: "pipe" });
  expect(result).toEqual({ status: "error", output: "pipe is not a regular file, so it can't be read." });
  expect((await read({ path: "src" })).output).toBe("src is not a regular file, so it can't be read.");
});

test("a binary file is refused", async () => {
  writeFileSync(join(ws, "image.bin"), new Uint8Array([137, 80, 78, 71, 0, 1, 2]));
  expect((await read({ path: "image.bin" })).output).toContain("binary");
});

test("a file over 2 MB is refused and not recorded", async () => {
  writeFileSync(join(ws, "big.txt"), "z".repeat(2 * 1024 * 1024 + 1));
  const ctx = newCtx();
  const result = await read({ path: "big.txt" }, ctx);
  expect(result.status).toBe("error");
  expect(result.output).toContain("2 MB");
  expect(ctx.seen.size).toBe(0);
});

test("a missing file and bad input are errors", async () => {
  expect((await read({ path: "nope.ts" })).status).toBe("error");
  expect((await read({ path: "" })).status).toBe("error");
  expect((await read({ path: "src/a.ts", limit: 0 })).status).toBe("error");
});
