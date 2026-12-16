// Finds the desk binary a box needs, at this laptop's version, and the hash
// the laptop computed for it. That hash is the trust root: the box's copy is
// checked against it before anything is installed (docs/spec/cloud.md, FC).
// desk never guesses a download URL; when nothing is here, the owner is told
// exactly what to build or fetch.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type ReleaseFound = { file: string; sha256: string; source: "self" | "releases" | "checkout" };
// The part of a you-run step that findRelease decides; plan.ts adds the rest.
export type ReleaseMissing = { kind: "you-run"; commands: string[][]; why: string };

export type ReleaseQuery = {
  version: string;
  os: string; // as the box's `uname -s` prints it: Linux or Darwin
  arch: string; // as `uname -m` prints it: x86_64, aarch64 or arm64
  home: string; // desk's data folder on this laptop
  checkout: string | null; // the source checkout this desk runs from, if any
  execPath: string;
  compiled: boolean;
};

// The release target names scripts/build.ts uses, such as linux-x64.
export function releaseTarget(os: string, arch: string): string {
  const platform = os === "Darwin" ? "darwin" : "linux";
  const cpu = arch === "x86_64" ? "x64" : "arm64";
  return `${platform}-${cpu}`;
}

// Same as scripts/build.ts's binaryName, which src/ can't import.
function binaryName(version: string, target: string): string {
  return `desk-${version}-${target}`;
}

function laptopTarget(): string {
  const os = process.platform === "darwin" ? "Darwin" : "Linux";
  const arch = process.arch === "x64" ? "x86_64" : "arm64";
  return releaseTarget(os, arch);
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

// null when the folder has no usable copy. A SHASUMS line that names the file
// but disagrees with it is a hard refusal, never a fall-through.
async function checkedCopy(dir: string, name: string): Promise<string | null> {
  const file = join(dir, name);
  const sumsFile = join(dir, "SHASUMS256.txt");
  if (!existsSync(file) || !existsSync(sumsFile)) return null;

  // `<hash>  <name>`, or `<hash> *<name>` from shasum's binary mode.
  const entries = readFileSync(sumsFile, "utf8").split("\n").map((line) => line.match(/^([0-9a-fA-F]{64}) [ *](.+)$/));
  const entry = entries.find((match) => match?.[2] === name);
  if (!entry) return null;

  const expected = entry[1]!.toLowerCase();
  const actual = await hashFile(file);
  if (actual !== expected) throw new Error(`${file} doesn't match its line in ${sumsFile}: refusing to use it`);
  return actual;
}

export async function findRelease(query: ReleaseQuery): Promise<ReleaseFound | ReleaseMissing> {
  const target = releaseTarget(query.os, query.arch);
  const name = binaryName(query.version, target);

  const isSameTarget = target === laptopTarget();
  if (query.compiled && isSameTarget) {
    return { file: query.execPath, sha256: await hashFile(query.execPath), source: "self" };
  }

  const releaseDir = join(query.home, "releases", query.version);
  const released = await checkedCopy(releaseDir, name);
  if (released) return { file: join(releaseDir, name), sha256: released, source: "releases" };

  if (query.checkout) {
    const distDir = join(query.checkout, "dist");
    const built = await checkedCopy(distDir, name);
    if (built) return { file: join(distDir, name), sha256: built, source: "checkout" };
    const why = `desk has no ${name} at version ${query.version}. Build it: run this in ${query.checkout}, then press "I ran it".`;
    return { kind: "you-run", commands: [["bun", "run", "build", target]], why };
  }

  const why = `desk has no ${name}. Put ${name} and SHASUMS256.txt from the v${query.version} release into ${releaseDir}/, then press "I ran it".`;
  return { kind: "you-run", commands: [], why };
}
