import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { capture, captured } from "../../src/tools/run-command.ts";

const KEEP_BYTES = 32 * 1024;

// The algorithm before HC, which copied the tail on every chunk: the reference
// the new one must match byte for byte.
function oldCaptured(chunks: Buffer[]): string {
  let head = Buffer.alloc(0);
  let tail = Buffer.alloc(0);
  let dropped = 0;
  for (const chunk of chunks) {
    const room = KEEP_BYTES - head.length;
    if (room > 0) head = Buffer.concat([head, chunk.subarray(0, room)]);
    const joined = Buffer.concat([tail, chunk.subarray(Math.max(room, 0))]);
    const excess = Math.max(joined.length - KEEP_BYTES, 0);
    dropped += excess;
    tail = joined.subarray(excess);
  }
  if (dropped === 0) return Buffer.concat([head, tail]).toString("utf8");
  return `${head.toString("utf8")}\n[... ${dropped} bytes cut ...]\n${tail.toString("utf8")}`;
}

function newCaptured(chunks: Buffer[]): string {
  const stream = new PassThrough();
  const cap = capture(stream);
  for (const chunk of chunks) stream.emit("data", chunk);
  return captured(cap);
}

// A seeded generator, so a failure reproduces.
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

// Printable bytes that change with position, so a boundary off by one shows.
function chunksOf(total: number, maxChunk: number, next: () => number): Buffer[] {
  const chunks: Buffer[] = [];
  let written = 0;
  while (written < total) {
    const size = Math.min(Math.floor(next() * maxChunk), total - written);
    const chunk = Buffer.alloc(size);
    for (let i = 0; i < size; i++) chunk[i] = 33 + ((written + i) % 94);
    chunks.push(chunk);
    written += size;
  }
  return chunks;
}

test("random chunk sizes give the same head, tail and count as the old algorithm", () => {
  const totals = [0, 10, KEEP_BYTES - 1, KEEP_BYTES, KEEP_BYTES + 1, 2 * KEEP_BYTES, 2 * KEEP_BYTES + 1, 300_000];
  const maxChunks = [1, 7, 1000, 40_000, 100_000];
  let seed = 1;
  for (const total of totals) {
    for (const maxChunk of maxChunks) {
      if (maxChunk === 1 && total > 2 * KEEP_BYTES + 1) continue;
      const chunks = chunksOf(total, maxChunk + 1, random(seed++));
      expect(newCaptured(chunks)).toBe(oldCaptured(chunks));
    }
  }
});

test("a chunk bigger than the head and the tail together keeps both ends", () => {
  const chunks = chunksOf(5 * KEEP_BYTES, 5 * KEEP_BYTES + 1, () => 1);
  expect(newCaptured(chunks)).toBe(oldCaptured(chunks));
  expect(newCaptured(chunks)).toContain(`[... ${3 * KEEP_BYTES} bytes cut ...]`);
});

test("10,000 chunks are joined once, not copied per chunk", () => {
  const chunks = chunksOf(1_000_000, 200, random(7));
  const original = Buffer.concat;
  let copies = 0;
  Buffer.concat = ((list, length) => {
    copies++;
    return original(list, length);
  }) as typeof Buffer.concat;
  try {
    newCaptured(chunks);
  } finally {
    Buffer.concat = original;
  }
  expect(chunks.length).toBeGreaterThan(9_000);
  expect(copies).toBeLessThanOrEqual(3);
});
