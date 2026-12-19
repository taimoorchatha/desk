import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractZip } from "../../src/browser/unzip";

const FIXTURE = join(import.meta.dir, "fixtures", "small.zip");
let work: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "desk-unzip-"));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

// Same-length replacement, so every offset in the zip stays right.
function patchedCopy(replace: Record<string, string>): string {
  let bytes = readFileSync(FIXTURE).toString("latin1");
  for (const [from, to] of Object.entries(replace)) bytes = bytes.replaceAll(from, to);
  const path = join(work, "patched.zip");
  writeFileSync(path, Buffer.from(bytes, "latin1"));
  return path;
}

// Sets the unix mode in the central header of the entry with this name.
function zipWithMode(name: string, mode: number): string {
  const bytes = readFileSync(FIXTURE);
  let cursor = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  while (bytes.toString("utf8", cursor + 46, cursor + 46 + bytes.readUInt16LE(cursor + 28)) !== name) {
    cursor += 46 + bytes.readUInt16LE(cursor + 28) + bytes.readUInt16LE(cursor + 30) + bytes.readUInt16LE(cursor + 32);
  }
  bytes.writeUInt16LE(3 << 8, cursor + 4);
  bytes.writeUInt32LE((mode << 16) >>> 0, cursor + 38);
  const path = join(work, "mode.zip");
  writeFileSync(path, bytes);
  return path;
}

test("extracts every file with its contents and mode", () => {
  const out = join(work, "out");
  extractZip(FIXTURE, out);
  expect(readFileSync(join(out, "docs/stored.txt"), "utf8")).toBe("stored text\n");
  expect(readFileSync(join(out, "docs/deflated.txt"), "utf8")).toBe("deflate me please\n".repeat(200));
  expect(readFileSync(join(out, "bin/tool"), "utf8")).toBe("#!/bin/sh\necho hi\n");
  expect(statSync(join(out, "bin/tool")).mode & 0o777).toBe(0o755);
  expect(statSync(join(out, "docs/stored.txt")).mode & 0o777).toBe(0o644);
  expect(statSync(join(out, "empty")).isDirectory()).toBe(true);
});

test("an entry named ../x refuses the whole zip and writes nothing", () => {
  const out = join(work, "out");
  expect(() => extractZip(patchedCopy({ aaaa: "../x" }), out)).toThrow("..");
  expect(existsSync(out)).toBe(false);
});

test("an entry with an absolute path refuses the whole zip and writes nothing", () => {
  const out = join(work, "out");
  expect(() => extractZip(patchedCopy({ bb: "/x" }), out)).toThrow("absolute");
  expect(existsSync(out)).toBe(false);
});

test("an entry with a link's mode refuses the whole zip and writes nothing", () => {
  const out = join(work, "out");
  expect(() => extractZip(zipWithMode("link", 0o120777), out)).toThrow("link");
  expect(existsSync(out)).toBe(false);
});

test("a truncated zip is refused and writes nothing", () => {
  const path = join(work, "cut.zip");
  writeFileSync(path, readFileSync(FIXTURE).subarray(0, 400));
  const out = join(work, "out");
  expect(() => extractZip(path, out)).toThrow("truncated");
  expect(existsSync(out)).toBe(false);
});

test("a damaged entry is refused", () => {
  const path = patchedCopy({ "stored text": "stored TEXT" });
  expect(() => extractZip(path, join(work, "out"))).toThrow("damaged");
});

test("set-id bits are dropped", () => {
  const out = join(work, "out");
  extractZip(zipWithMode("link", 0o104755), out);
  expect(statSync(join(out, "link")).mode & 0o7777).toBe(0o755);
  expect(readdirSync(out)).toContain("link");
});
