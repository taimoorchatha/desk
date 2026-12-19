// Where desk's releases are, and how one is fetched and checked
// (docs/spec/update.md). GitHub's API over https serves a public repo with no
// credentials. A private repo answers 404 there, and then `gh`, signed in as
// the owner, finds and downloads the release instead.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isLoopbackHost } from "../llm/endpoints.ts";

export const REPO = "taimoorchatha/desk";
export const GITHUB_API = "https://api.github.com";
const SUMS = "SHASUMS256.txt";
const ASK_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

export type Gh = (args: string[]) => { code: number; stdout: string; stderr: string };
export type Release = { version: string; via: "https" | "gh" };

// DESK_UPDATE_FAKE points the API and the downloads at a fake release server on
// this machine for tests, honoured only in dev mode, as DESK_CHATGPT_FAKE is.
export function releaseServer(env: Record<string, string | undefined>): { api: string; downloads: string } {
  const fake = env.DESK_DEV === "1" ? env.DESK_UPDATE_FAKE : undefined;
  const url = fake ? URL.parse(fake) : null;
  const isLocalOrigin = url !== null && url.protocol === "http:" && isLoopbackHost(url.hostname) && url.origin === fake;
  if (!isLocalOrigin) return { api: GITHUB_API, downloads: "https://github.com" };
  return { api: fake!, downloads: fake! };
}

// A tag is GitHub's answer, so only a plain vX.Y.Z (or vX.Y.Z-pre) is taken.
export function versionOf(tag: unknown): string | null {
  if (typeof tag !== "string") return null;
  return /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/.exec(tag.trim())?.[1] ?? null;
}

function newestThroughGh(gh: Gh): Release {
  const answer = gh(["release", "view", "--repo", REPO, "--json", "tagName", "--jq", ".tagName"]);
  if (answer.code === 127) throw new Error("GitHub shows no public release, and gh isn't installed to look in the private repo; install the GitHub CLI and run `gh auth login`");
  if (answer.code !== 0) throw new Error(`gh couldn't find the newest release: ${answer.stderr.trim()}`);
  const version = versionOf(answer.stdout);
  if (!version) throw new Error("the newest release's tag isn't of the form vX.Y.Z");
  return { version, via: "gh" };
}

// Throws with a plain reason, which the caller prints.
export async function newestRelease(env: Record<string, string | undefined>, gh: Gh): Promise<Release> {
  const { api } = releaseServer(env);
  const headers = { accept: "application/vnd.github+json" };
  const res = await fetch(`${api}/repos/${REPO}/releases/latest`, { headers, signal: AbortSignal.timeout(ASK_TIMEOUT_MS) });
  if (res.status === 404) return newestThroughGh(gh);
  if (!res.ok) throw new Error(`GitHub answered ${res.status} when asked for the newest release`);
  const body = (await res.json().catch(() => null)) as { tag_name?: unknown } | null;
  const version = versionOf(body?.tag_name);
  if (!version) throw new Error("the newest release's tag isn't of the form vX.Y.Z");
  return { version, via: "https" };
}

// Only a line of a plain hash, two spaces and exactly this name counts, as in install.sh.
export function expectedHash(sums: string, name: string): string | null {
  for (const line of sums.split("\n")) {
    const [hash, file, ...rest] = line.trimEnd().split("  ");
    const isThisFile = file === name && rest.length === 0;
    if (isThisFile && /^[0-9a-f]{64}$/.test(hash!)) return hash!;
  }
  return null;
}

async function fetchTo(url: string, path: string): Promise<void> {
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`could not download ${url} (${res.status})`);
  writeFileSync(path, new Uint8Array(await res.arrayBuffer()));
}

// Downloads the binary for target into folder and returns its path, only once
// its hash matches the release's SHASUMS256.txt.
export async function downloadChecked(release: Release, target: string, folder: string, env: Record<string, string | undefined>, gh: Gh): Promise<string> {
  const tag = `v${release.version}`;
  const name = `desk-${release.version}-${target}`;
  if (release.via === "gh") {
    const answer = gh(["release", "download", tag, "--repo", REPO, "--dir", folder, "--pattern", SUMS, "--pattern", name]);
    if (answer.code !== 0) throw new Error(`gh couldn't download ${tag}: ${answer.stderr.trim()}`);
  } else {
    const base = `${releaseServer(env).downloads}/${REPO}/releases/download/${tag}`;
    await fetchTo(`${base}/${SUMS}`, join(folder, SUMS));
    if (!expectedHash(readFileSync(join(folder, SUMS), "utf8"), name)) throw new Error(`${tag} has no desk binary for ${target}`);
    await fetchTo(`${base}/${name}`, join(folder, name));
  }
  const expected = expectedHash(readFileSync(join(folder, SUMS), "utf8"), name);
  if (!expected) throw new Error(`${tag} has no desk binary for ${target}`);
  const binary = join(folder, name);
  const actual = createHash("sha256").update(readFileSync(binary)).digest("hex");
  if (actual !== expected) throw new Error(`checksum mismatch for ${name} (expected ${expected}, got ${actual}); nothing was changed`);
  return binary;
}
