// Unpacks an export zip (ChatGPT, Claude.ai, Kiro's /chat save) into a folder
// a reader can read (docs/spec/import.md, decision 8). The system's unzip runs
// in the sandbox, with a fresh temp folder as its only writable place and no
// network, so a hostile zip can't write outside it. Entries named outside the
// zip are left out, and every link or other non-file it made is removed, so
// each path a reader opens afterwards is a real file inside the folder.
import { chmod, copyFile, mkdir, readdir, rm, stat, unlink } from "node:fs/promises";
import { statfsSync } from "node:fs";
import { basename, join } from "node:path";
import { bwrapTooOldAtStart } from "../sandbox/bwrap-version.ts";
import { defaultPolicy, sandboxedSpawn, threadTempDir } from "../sandbox/index.ts";
import { smallEnv } from "../sandbox/small-env.ts";
import type { ReadProblem } from "./form.ts";

// temp: the caller removes it when done. folder: what the zip holds.
// problems: each entry left out, for the dry run.
export type Unzipped = { temp: string; folder: string; problems: ReadProblem[] };
export type UnzipOptions = { signal?: AbortSignal; freeBytes?: (folder: string) => number };

const SPARE_BYTES = 1024 ** 3;
// unzip is told each name to leave out on its command line, so a zip with more
// than this many is refused whole.
const MOST_LEFT_OUT = 100;
// How often the disk is measured while unzip writes.
const DISK_POLL_MS = 50;

function freeBytesOn(folder: string): number {
  const disk = statfsSync(folder);
  return disk.bavail * disk.bsize;
}

function namesOutside(name: string): boolean {
  const parts = name.split(/[\\/]/);
  const isAbsolute = name.startsWith("/") || name.startsWith("\\");
  const hasDrive = /^[A-Za-z]:/.test(name);
  return isAbsolute || hasDrive || parts.includes("..");
}

// unzip reads a name to leave out as a pattern; a wildcard in brackets is literal.
function literal(name: string): string {
  return name.replace(/[[*?]/g, (char) => `[${char}]`);
}

type Ran = { code: number | null; out: string };

function runUnzip(args: string[], temp: string, signal?: AbortSignal): Promise<Ran> {
  // bwrap's refusal exits 1, which check() takes for unzip's warnings, so an
  // old bwrap imported every export as empty (issue #99).
  const tooOld = bwrapTooOldAtStart();
  if (tooOld) throw new Error(`The sandbox can't start, so desk didn't unzip the export: ${tooOld.detail}. The owner can fix it: ${tooOld.fix}`);
  const policy = defaultPolicy(temp, temp, false);
  const child = sandboxedSpawn(["unzip", ...args], policy, { cwd: temp, env: smallEnv(), signal });
  let out = "";
  child.stdout!.on("data", (chunk) => (out += chunk));
  child.stderr!.resume();
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, out }));
  });
}

// unzip exits 1 for warnings, with everything it could read unpacked.
function check(ran: Ran, zip: string): void {
  if (ran.code === 0 || ran.code === 1) return;
  throw new Error(`desk couldn't unzip ${basename(zip)}: unzip can't read it (exit ${ran.code})`);
}

// A zip's headers can claim any size, and Info-ZIP writes all an entry
// inflates to, so the disk itself is watched while unzip writes: once less
// than SPARE_BYTES is free, unzip is stopped.
async function unzipWatched(args: string[], zip: string, temp: string, options: UnzipOptions): Promise<void> {
  const freeBytes = options.freeBytes ?? freeBytesOn;
  const isFull = () => freeBytes(temp) < SPARE_BYTES;
  const full = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, full.signal]) : full.signal;
  const watch = setInterval(() => {
    if (isFull()) full.abort();
  }, DISK_POLL_MS);
  let ran: Ran;
  try {
    ran = await runUnzip(args, temp, signal);
  } finally {
    clearInterval(watch);
  }
  // Measured once more at the end: a fast unzip can finish between two polls.
  if (full.signal.aborted || isFull()) throw new Error(`${basename(zip)} unzips to more than the disk has free less 1 GB`);
  check(ran, zip);
}

// Info-ZIP gives each folder the mode the zip names, and a folder marked 0555
// or 0000 can be neither read nor emptied, so each is handed back to desk
// before anything reads or removes it. Links are left alone: chmod follows them.
async function openUp(folder: string): Promise<void> {
  await chmod(folder, 0o700);
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) await openUp(path);
    if (entry.isFile()) await chmod(path, 0o600);
  }
}

// Removes a temp folder unzipExport made, whatever modes the zip gave its folders.
export async function removeTemp(temp: string): Promise<void> {
  await openUp(temp);
  await rm(temp, { recursive: true, force: true });
}

// Walks without following links: a link to a folder is removed like any other.
async function removeNonFiles(folder: string, under = ""): Promise<ReadProblem[]> {
  const problems: ReadProblem[] = [];
  for (const entry of await readdir(join(folder, under), { withFileTypes: true })) {
    const name = join(under, entry.name);
    if (entry.isDirectory()) problems.push(...(await removeNonFiles(folder, name)));
    if (entry.isDirectory() || entry.isFile()) continue;
    await unlink(join(folder, name));
    problems.push({ problem: "this entry is a link, not a file, so it is left out", file: name });
  }
  return problems;
}

export async function unzipExport(zip: string, options: UnzipOptions = {}): Promise<Unzipped> {
  const temp = threadTempDir(`import-${crypto.randomUUID()}`);
  try {
    const freeBytes = options.freeBytes ?? freeBytesOn;
    const { size } = await stat(zip);
    if (size > freeBytes(temp) - SPARE_BYTES) throw new Error(`${basename(zip)} is bigger than the disk has free less 1 GB`);
    // The sandbox can't read the owner's home, so unzip reads a copy.
    const copy = join(temp, "export.zip");
    await copyFile(zip, copy);

    const listed = await runUnzip(["-Z1", copy], temp, options.signal);
    check(listed, zip);
    const outside = listed.out.split("\n").filter(namesOutside);
    if (outside.length > MOST_LEFT_OUT) throw new Error(`${basename(zip)} names ${outside.length} files outside itself, so desk won't unzip it`);

    const totals = await runUnzip(["-Zt", copy], temp, options.signal);
    check(totals, zip);
    // What the zip declares refuses an honest big one before anything is
    // written; unzipWatched catches one that lies. An empty zip has no totals line.
    const bytes = Number(/(\d+) bytes uncompressed/.exec(totals.out)?.[1] ?? 0);
    const fits = bytes <= freeBytes(temp) - SPARE_BYTES;
    if (!fits) throw new Error(`${basename(zip)} unzips to ${bytes} bytes, more than the disk has free less 1 GB`);

    const folder = join(temp, "export");
    await mkdir(folder);
    const leaveOut = outside.length > 0 ? ["-x", ...outside.map(literal)] : [];
    await unzipWatched(["-qq", "-o", copy, "-d", folder, ...leaveOut], zip, temp, options);
    await rm(copy);

    const problems = outside.map((name) => ({ problem: "this entry names a place outside the zip, so it is left out", file: name }));
    await openUp(folder);
    problems.push(...(await removeNonFiles(folder)));
    return { temp, folder, problems };
  } catch (error) {
    // The unzip's own error says more than a failed cleanup would.
    await removeTemp(temp).catch(() => {});
    throw error;
  }
}
