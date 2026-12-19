import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { readLines } from "../../src/import/lines.ts";

const scratch = mkdtempSync(join(tmpdir(), "desk-lines-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

async function collect(path: string) {
  const lines = [];
  for await (const line of readLines(path)) lines.push(line);
  return lines;
}

test("lines are numbered from 1, and a last line with no newline is kept", async () => {
  const path = join(scratch, "a.jsonl");
  writeFileSync(path, "one\ntwo\n\nlast");
  expect(await collect(path)).toEqual([
    { n: 1, text: "one" },
    { n: 2, text: "two" },
    { n: 3, text: "" },
    { n: 4, text: "last" },
  ]);
});

test("a multi-byte character split across chunks survives", async () => {
  const path = join(scratch, "wide.jsonl");
  const long = "é".repeat(200_000);
  writeFileSync(path, `${long}\nnext\n`);
  const lines = await collect(path);
  expect(lines[0]!.text).toBe(long);
  expect(lines[1]).toEqual({ n: 2, text: "next" });
});

test("a gzipped file reads the same as the plain one", async () => {
  const path = join(scratch, "b.jsonl.gz");
  writeFileSync(path, gzipSync("one\ntwo\n"));
  expect(await collect(path)).toEqual([
    { n: 1, text: "one" },
    { n: 2, text: "two" },
  ]);
});

test("a file that is not gzip fails the read instead of yielding garbage", async () => {
  const path = join(scratch, "c.jsonl.gz");
  writeFileSync(path, "plain text, not gzip\n");
  expect(collect(path)).rejects.toThrow();
});

test("a line over 16 MB comes back without text and the next line still reads", async () => {
  const path = join(scratch, "huge.jsonl");
  writeFileSync(path, `${"x".repeat(16 * 1024 * 1024 + 1)}\nafter\n`);
  expect(await collect(path)).toEqual([
    { n: 1, text: undefined },
    { n: 2, text: "after" },
  ]);
});

test("an abort stops a read inside one endless gzipped line within a chunk", async () => {
  const path = join(scratch, "endless.jsonl.gz");
  const megabyte = "x".repeat(1024 * 1024);
  // 100 MB with no newline, about 0.1 MB on disk: reading it all takes seconds.
  writeFileSync(path, gzipSync(megabyte.repeat(100), { level: 1 }));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const start = performance.now();
  for await (const _ of readLines(path, controller.signal)) {
    // an endless line never yields
  }
  expect(performance.now() - start).toBeLessThan(1000);
}, 60_000);

test("a zstd file reads the same as the plain one", async () => {
  const path = join(scratch, "d.jsonl.zst");
  writeFileSync(path, zstdCompressSync("one\ntwo\n"));
  expect(await collect(path)).toEqual([
    { n: 1, text: "one" },
    { n: 2, text: "two" },
  ]);
});

test("a file that unpacks past maxChars ends with an overBudget line, however small it is packed", async () => {
  const path = join(scratch, "bomb.jsonl.gz");
  writeFileSync(path, gzipSync(("x".repeat(999) + "\n").repeat(500)));
  const lines = [];
  for await (const line of readLines(path, undefined, 10_000)) lines.push(line);
  expect(lines.at(-1)).toMatchObject({ text: undefined, overBudget: true });
  expect(lines.length).toBeLessThan(30);
  expect(lines.slice(0, -1).every((line) => line.text?.length === 999)).toBe(true);
});
