// Copies a chat's attachments into desk's data folder (docs/spec/import.md,
// decision 8), each named by its sha256, so the same image in 50 chats is one
// file. Only bytes the source keeps itself are copied: base64 from the
// transcript, or a file whose real path stays inside the source's folder.
// Anything else, anything over a limit, and anything but an image, a PDF or
// text stays a reference with its name and size, counted in the tally.
import { createHash } from "node:crypto";
import { mkdir, open, realpath, rename, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { isHidden } from "../sandbox/index.ts";
import type { EventData } from "../types.ts";
import type { FileRef } from "./form.ts";

export type KeptFile = NonNullable<EventData["import.message"]["files"]>[number];
export type FileLimits = { file: number; batch: number };
export const FILE_LIMITS: FileLimits = { file: 20 * 1024 * 1024, batch: 2 * 1024 ** 3 };

// The file route serves each of these with this type, and nothing else.
export const KEPT_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml", "application/pdf", "text/plain", "text/markdown", "text/csv"];

// kept: copied, or in a check, would be. bytes: what the batch adds to the
// disk; a file already stored adds nothing. The rest count references by why.
export type FileTally = { kept: number; bytes: number; tooLarge: number; otherType: number; missing: number; outside: number };
type Reason = "tooLarge" | "otherType" | "missing" | "outside";

// root: the folder a path must stay inside. store: where copies go, absent in
// a check, which measures and copies nothing. home and hidden: the owner's
// real home folder and the paths hidden from commands, as desk's thread sees them.
export type FileStep = { root: string; store?: string; limits: FileLimits; home: string; hidden: string[]; tally: FileTally };

const MAX_NAME = 255;

export function emptyTally(): FileTally {
  return { kept: 0, bytes: 0, tooLarge: 0, otherType: 0, missing: 0, outside: 0 };
}

function isInside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  const leaves = fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot);
  return !leaves;
}

// The file a path really names, if it is a regular file inside root. A link
// is followed only to see where it leads, so one out of the folder is refused.
// A root holding the home folder or a hidden path (desk's data folder among
// them) would let a source name ~/.ssh's key or desk.db, so it gives none;
// nor is anything hidden from commands read, wherever the root is.
async function realFile(path: string, step: FileStep): Promise<{ path: string; size: number } | "missing" | "outside"> {
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    return "missing";
  }
  const root = await realpath(step.root);
  if (!isInside(root, real)) return "outside";
  const holdsSecrets = [step.home, ...step.hidden].some((secret) => isInside(root, secret));
  if (holdsSecrets || isHidden(real, step.hidden)) return "outside";
  const info = await stat(real);
  return info.isFile() ? { path: real, size: info.size } : "outside";
}

// Reads at most `size` bytes, so a file that grew since it was measured can't
// take more than its limit.
async function readUpTo(path: string, size: number): Promise<Buffer> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await file.read(buffer, 0, size, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

// Written under a temporary name and renamed, so a crash never leaves a short
// file under a hash that later imports would trust.
async function store(folder: string, target: string, data: Buffer): Promise<void> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const partial = `${target}.${crypto.randomUUID()}.part`;
  await writeFile(partial, data, { mode: 0o600 });
  await rename(partial, target);
}

export async function keepFile(step: FileStep, ref: FileRef): Promise<KeptFile> {
  const name = ref.name.slice(0, MAX_NAME);
  const mime = ref.mime.split(";")[0]!.trim().toLowerCase().slice(0, MAX_NAME);
  const reference = (bytes: number, why: Reason): KeptFile => {
    step.tally[why]++;
    return { name, mime, bytes };
  };
  const from = ref.from;
  if ("missing" in from) return reference(0, "missing");

  let bytes: number;
  let read: () => Promise<Buffer>;
  if ("base64" in from) {
    const data = Buffer.from(from.base64, "base64");
    bytes = data.length;
    read = async () => data;
  } else {
    const found = await realFile(from.path, step);
    if (typeof found === "string") return reference(0, found);
    bytes = found.size;
    read = () => readUpTo(found.path, found.size);
  }
  if (!KEPT_TYPES.includes(mime)) return reference(bytes, "otherType");
  if (bytes > step.limits.file) return reference(bytes, "tooLarge");

  // A check can't tell which files are stored already without reading them
  // all, so it counts every one: its total can only be above what the import adds.
  if (step.store === undefined) {
    if (step.tally.bytes + bytes > step.limits.batch) return reference(bytes, "tooLarge");
    step.tally.kept++;
    step.tally.bytes += bytes;
    return { name, mime, bytes };
  }
  const data = await read();
  const sha256 = createHash("sha256").update(data).digest("hex");
  const target = join(step.store, sha256);
  const isStored = await stat(target).then(() => true, () => false);
  if (!isStored && step.tally.bytes + data.length > step.limits.batch) return reference(data.length, "tooLarge");
  if (!isStored) {
    await store(step.store, target, data);
    step.tally.bytes += data.length;
  }
  step.tally.kept++;
  return { name, mime, bytes: data.length, sha256 };
}
