// desk's own zip reader, for the pinned Chromium download (browser.md, "How
// desk installs it"). Bun.Archive reads only tar, and `unzip` isn't on every
// Linux. The download's hash is checked first, so the refusals here are a
// second line of defence: the whole zip is checked before anything is written.
import { chmodSync, closeSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";

const END_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const END_RECORD_SIZE = 22;
const CENTRAL_HEADER_SIZE = 46;
const LOCAL_HEADER_SIZE = 30;
const MAX_COMMENT_SIZE = 0xffff;
const ZIP64_MARKER = 0xffffffff;
const STORED = 0;
const DEFLATED = 8;
const ENCRYPTED_FLAG = 1;
const UNIX_HOST = 3;
const TYPE_MASK = 0o170000;
const FILE_TYPE = 0o100000;
const DIRECTORY_TYPE = 0o040000;

interface Entry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  isDirectory: boolean;
  mode: number;
}

function readAt(fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  const got = readSync(fd, buffer, 0, length, position);
  if (got !== length) throw new Error("zip is truncated");
  return buffer;
}

function readEndRecord(fd: number, zipSize: number): { count: number; start: number; size: number } {
  const tailSize = Math.min(zipSize, END_RECORD_SIZE + MAX_COMMENT_SIZE);
  const tail = readAt(fd, zipSize - tailSize, tailSize);
  for (let at = tail.length - END_RECORD_SIZE; at >= 0; at--) {
    if (tail.readUInt32LE(at) !== END_SIGNATURE) continue;
    const hasZip64Locator = at >= 20 && tail.readUInt32LE(at - 20) === ZIP64_LOCATOR_SIGNATURE;
    const count = tail.readUInt16LE(at + 10);
    const size = tail.readUInt32LE(at + 12);
    const start = tail.readUInt32LE(at + 16);
    const isZip64 = hasZip64Locator || count === 0xffff || size === ZIP64_MARKER || start === ZIP64_MARKER;
    if (isZip64) throw new Error("zip64 archives are not supported");
    return { count, start, size };
  }
  throw new Error("zip is truncated: no end record");
}

function checkName(name: string): void {
  const isAbsolute = name.startsWith("/") || name.startsWith("\\") || /^[a-zA-Z]:/.test(name);
  if (isAbsolute) throw new Error(`zip entry has an absolute path: ${name}`);
  const parts = name.split(/[/\\]/);
  if (parts.includes("..")) throw new Error(`zip entry has a .. part: ${name}`);
  if (name.includes("\0")) throw new Error("zip entry name holds a NUL");
}

function parseEntries(central: Buffer, count: number, zipSize: number): Entry[] {
  const entries: Entry[] = [];
  let at = 0;
  for (let index = 0; index < count; index++) {
    const isHeader = at + CENTRAL_HEADER_SIZE <= central.length && central.readUInt32LE(at) === CENTRAL_SIGNATURE;
    if (!isHeader) throw new Error("zip is truncated: bad central directory");
    const hostSystem = central.readUInt16LE(at + 4) >> 8;
    const flags = central.readUInt16LE(at + 8);
    const nameLength = central.readUInt16LE(at + 28);
    const extraLength = central.readUInt16LE(at + 30);
    const commentLength = central.readUInt16LE(at + 32);
    const name = central.toString("utf8", at + CENTRAL_HEADER_SIZE, at + CENTRAL_HEADER_SIZE + nameLength);
    const unixMode = hostSystem === UNIX_HOST ? central.readUInt32LE(at + 38) >>> 16 : 0;
    const type = unixMode & TYPE_MASK;
    const hasOtherType = type !== 0 && type !== FILE_TYPE && type !== DIRECTORY_TYPE;
    if (hasOtherType) throw new Error(`zip entry is a link or special file: ${name}`);
    if (flags & ENCRYPTED_FLAG) throw new Error(`zip entry is encrypted: ${name}`);
    checkName(name);
    const entry: Entry = {
      name,
      method: central.readUInt16LE(at + 10),
      crc: central.readUInt32LE(at + 16),
      compressedSize: central.readUInt32LE(at + 20),
      size: central.readUInt32LE(at + 24),
      localOffset: central.readUInt32LE(at + 42),
      isDirectory: name.endsWith("/") || type === DIRECTORY_TYPE,
      mode: unixMode & 0o777,
    };
    const isZip64 = [entry.compressedSize, entry.size, entry.localOffset].includes(ZIP64_MARKER);
    if (isZip64) throw new Error(`zip64 sizes are not supported: ${name}`);
    const isKnownMethod = entry.method === STORED || entry.method === DEFLATED;
    if (!isKnownMethod) throw new Error(`zip entry uses an unsupported method: ${name}`);
    const isInside = entry.localOffset + LOCAL_HEADER_SIZE + entry.compressedSize <= zipSize;
    if (!isInside) throw new Error(`zip is truncated: ${name} runs past the end`);
    entries.push(entry);
    at += CENTRAL_HEADER_SIZE + nameLength + extraLength + commentLength;
  }
  return entries;
}

function readContent(fd: number, entry: Entry): Buffer {
  const local = readAt(fd, entry.localOffset, LOCAL_HEADER_SIZE);
  if (local.readUInt32LE(0) !== LOCAL_SIGNATURE) throw new Error(`zip is damaged: ${entry.name}`);
  const dataStart = entry.localOffset + LOCAL_HEADER_SIZE + local.readUInt16LE(26) + local.readUInt16LE(28);
  const stored = readAt(fd, dataStart, entry.compressedSize);
  const content =
    entry.method === STORED ? stored : inflateRawSync(stored, { maxOutputLength: Math.max(entry.size, 1) });
  const isWholeAndIntact = content.length === entry.size && crc32(content) === entry.crc;
  if (!isWholeAndIntact) throw new Error(`zip is damaged: ${entry.name}`);
  return content;
}

// `destination` must not exist yet: the caller makes a fresh folder name each time.
export function extractZip(zipPath: string, destination: string): void {
  const fd = openSync(zipPath, "r");
  try {
    const zipSize = fstatSync(fd).size;
    const end = readEndRecord(fd, zipSize);
    const isInside = end.start + end.size <= zipSize;
    if (!isInside) throw new Error("zip is truncated: central directory runs past the end");
    const entries = parseEntries(readAt(fd, end.start, end.size), end.count, zipSize);

    mkdirSync(destination);
    for (const entry of entries) {
      const target = join(destination, entry.name);
      if (entry.isDirectory) {
        mkdirSync(target, { recursive: true });
        continue;
      }
      mkdirSync(dirname(target), { recursive: true });
      // "wx" creates the file new, so nothing already there is followed or overwritten.
      writeFileSync(target, readContent(fd, entry), { flag: "wx" });
      // The mode drops set-id and sticky bits; a zip with no unix mode gets 0644.
      chmodSync(target, entry.mode === 0 ? 0o644 : entry.mode);
    }
  } finally {
    closeSync(fd);
  }
}
