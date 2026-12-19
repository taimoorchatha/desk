// Splits a file into lines without holding more than one in memory; a .gz file
// is unzipped, and a .zst (Codex compresses idle sessions) decompressed, on the way. A line over 16 MB comes back as text: undefined, so
// the reader can report it and carry on with the next one.
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { createGunzip, createZstdDecompress } from "node:zlib";

const MAX_LINE_CHARS = 16 * 1024 * 1024;

// overBudget: the file unpacked past maxChars; this is the last line the reader gets.
export type SourceLine = { n: number; text: string | undefined; overBudget?: true };

// An abort ends the stream at the next chunk, even inside one endless line.
// A small .gz or .zst can unpack to gigabytes, so maxChars bounds what is read from one.
export async function* readLines(path: string, signal?: AbortSignal, maxChars?: number): AsyncGenerator<SourceLine> {
  const file = createReadStream(path);
  const stream = path.endsWith(".gz") ? pipeline(file, createGunzip(), () => {}) : path.endsWith(".zst") ? pipeline(file, createZstdDecompress(), () => {}) : file;
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let n = 1;
  let tooLong = false;
  let unpacked = 0;

  for await (const chunk of stream) {
    if (signal?.aborted) return;
    const text = decoder.write(chunk);
    unpacked += text.length;
    if (maxChars !== undefined && unpacked > maxChars) return yield { n, text: undefined, overBudget: true };
    // Without a newline the line is still growing: don't re-scan it per chunk.
    const parts = text.includes("\n") ? (pending + text).split("\n") : [pending + text];
    pending = parts.pop()!;
    for (const part of parts) {
      yield { n, text: tooLong || part.length > MAX_LINE_CHARS ? undefined : part };
      tooLong = false;
      n++;
    }
    if (pending.length > MAX_LINE_CHARS) {
      pending = "";
      tooLong = true;
    }
  }
  pending += decoder.end();
  if (pending !== "" || tooLong) yield { n, text: tooLong ? undefined : pending };
}
