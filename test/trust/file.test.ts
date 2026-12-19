import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bwrapArgs } from "../../src/sandbox/bwrap.ts";
import { defaultPolicy, isHidden } from "../../src/sandbox/index.ts";
import { approvedFiles, approveFile, forgetFiles, readTrust } from "../../src/trust/file.ts";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
let base: string;
let file: string;
let repo: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "desk-trust-")));
  file = join(base, "desk-home", "trust.json");
  repo = join(base, "repo");
  mkdirSync(join(repo, "sub"), { recursive: true });
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

test("no file trusts nothing and has no problem", () => {
  expect(readTrust(file)).toEqual({ trust: { folders: [] } });
  expect(approvedFiles(file, repo).size).toBe(0);
});

test("approving pins the file's hash; a changed file reads as changed", () => {
  approveFile(file, repo, "AGENTS.md", HASH_A);
  expect(approvedFiles(file, repo)).toEqual(new Map([["AGENTS.md", HASH_A]]));
  expect(approvedFiles(file, repo).get("AGENTS.md") === HASH_B).toBe(false);
  approveFile(file, repo, "AGENTS.md", HASH_B);
  expect(approvedFiles(file, repo).get("AGENTS.md")).toBe(HASH_B);
  expect(readTrust(file).trust.folders).toHaveLength(1);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

test("an entry matches the folder's exact real path, never a subfolder or a parent", () => {
  symlinkSync(repo, join(base, "link"));
  approveFile(file, join(base, "link"), "AGENTS.md", HASH_A);
  expect(readTrust(file).trust.folders[0]!.folder).toBe(repo);
  expect(approvedFiles(file, repo).get("AGENTS.md")).toBe(HASH_A);
  expect(approvedFiles(file, join(repo, "sub")).size).toBe(0);
  expect(approvedFiles(file, base).size).toBe(0);
});

test("a malformed file trusts nothing, says why, and is never overwritten", () => {
  const good = { folders: [{ folder: repo, files: { "AGENTS.md": HASH_A } }] };
  const broken = [
    "{ not json",
    JSON.stringify({ ...good, extra: true }),
    JSON.stringify({ folders: [{ ...good.folders[0], extra: 1 }] }),
    JSON.stringify({ folders: [{ folder: repo, files: { "AGENTS.md": "abc" } }] }),
    JSON.stringify({ folders: [{ folder: "repo", files: {} }] }),
    JSON.stringify({ folders: [good.folders[0], good.folders[0]] }),
  ];
  for (const text of broken) {
    mkdirSync(join(base, "desk-home"), { recursive: true });
    writeFileSync(file, text);
    expect(readTrust(file).problem).toBeDefined();
    expect(approvedFiles(file, repo).size).toBe(0);
    expect(() => approveFile(file, repo, "CLAUDE.md", HASH_B)).toThrow("Nothing was written");
    expect(readFileSync(file, "utf8")).toBe(text);
  }
});

test("a bad hash or path is refused and nothing is written", () => {
  approveFile(file, repo, "AGENTS.md", HASH_A);
  const before = readFileSync(file, "utf8");
  expect(() => approveFile(file, repo, "CLAUDE.md", "not-a-hash")).toThrow();
  for (const path of ["", "/etc/passwd", "__proto__"]) expect(() => approveFile(file, repo, path, HASH_B)).toThrow();
  expect(readFileSync(file, "utf8")).toBe(before);
});

test("forgetting one file or a whole folder; m5a's trusted switch is kept", () => {
  approveFile(file, repo, "AGENTS.md", HASH_A);
  approveFile(file, repo, "sub/AGENTS.md", HASH_B);
  forgetFiles(file, repo, "AGENTS.md");
  expect(approvedFiles(file, repo)).toEqual(new Map([["sub/AGENTS.md", HASH_B]]));
  forgetFiles(file, repo);
  expect(readTrust(file).trust.folders).toEqual([]);

  writeFileSync(file, JSON.stringify({ folders: [{ folder: repo, trusted: true, files: { "AGENTS.md": HASH_A } }] }));
  forgetFiles(file, repo);
  expect(readTrust(file).trust.folders).toEqual([{ folder: repo, trusted: true, files: {} }]);
  approveFile(file, repo, "AGENTS.md", HASH_B);
  expect(readTrust(file).trust.folders[0]!.trusted).toBe(true);
});

// Hidden with desk's data folder, so commands can neither read nor write it.
// On Linux bwrap binds each protected file back read-only over the hidden
// folder's tmpfs, so listing trust.json as protected would let commands read it.
test("commands can't reach trust.json: it is hidden, and bwrap never binds it back", () => {
  const savedHome = process.env.HOME;
  const home = join(base, "home");
  const trust = join(home, ".desk", "trust.json");
  mkdirSync(join(home, ".desk"), { recursive: true });
  mkdirSync(join(home, "ws"));
  writeFileSync(trust, "{}");
  process.env.HOME = home;
  try {
    expect(isHidden(trust)).toBe(true);
    const policy = defaultPolicy(join(home, "ws"), join(base, "tmp"), false);
    const args = bwrapArgs(["true"], policy, [home], join(home, "ws")).join(" ");
    expect(args).toContain(`--tmpfs ${join(home, ".desk")}`);
    expect(args).not.toContain(`--ro-bind ${trust}`);
  } finally {
    process.env.HOME = savedHome;
  }
});
