import { afterAll, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { capInstructions, findInstructionFiles } from "../../src/instructions/find.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-find-")));
const home = join(base, "home");
afterAll(() => rmSync(base, { recursive: true, force: true }));

function put(path: string, text: string | Uint8Array) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

test("a repository: from its root down, one file per folder, AGENTS.md first, closest last", () => {
  const root = join(home, "g503");
  put(join(home, "AGENTS.md"), "above the root");
  mkdirSync(join(root, ".git"), { recursive: true });
  put(join(root, "AGENTS.md"), "root agents");
  put(join(root, "CLAUDE.md"), "root claude");
  put(join(root, "pkg", "CLAUDE.md"), "pkg claude");
  put(join(root, "pkg", "sub", ".claude", "CLAUDE.md"), "sub dot claude");
  const found = findInstructionFiles(join(root, "pkg", "sub"), home);
  expect(found.stop).toBe(root);
  expect(found.files.map((file) => file.text)).toEqual(["root agents", "pkg claude", "sub dot claude"]);
  expect(found.files[0]!.path).toBe(join(root, "AGENTS.md"));
  expect(found.skipped).toEqual([]);
});

test("a worktree's .git file is a stop point too", () => {
  const root = join(home, "worktree");
  put(join(root, ".git"), "gitdir: /elsewhere\n");
  put(join(root, "AGENTS.md"), "worktree rules");
  mkdirSync(join(root, "src"), { recursive: true });
  const found = findInstructionFiles(join(root, "src"), home);
  expect(found.stop).toBe(root);
  expect(found.files.map((file) => file.text)).toEqual(["worktree rules"]);
});

test("without a repository at or below home, the chat's folder alone", () => {
  mkdirSync(join(base, ".git"), { recursive: true });
  const folder = join(home, "loose", "inner");
  put(join(home, "loose", "AGENTS.md"), "parent, not read");
  put(join(folder, "CLAUDE.md"), "folder rules");
  const found = findInstructionFiles(folder, home);
  expect(found.stop).toBe(folder);
  expect(found.files.map((file) => file.text)).toEqual(["folder rules"]);
});

test("outside home, the search never climbs to home's ancestors", () => {
  const users = join(base, "above", "Users");
  const me = join(users, "me");
  mkdirSync(join(users, ".git"), { recursive: true });
  mkdirSync(me, { recursive: true });
  put(join(users, "AGENTS.md"), "above home");
  put(join(users, "Shared", "proj", "AGENTS.md"), "proj rules");
  const found = findInstructionFiles(join(users, "Shared", "proj"), me);
  expect(found.stop).toBe(join(users, "Shared", "proj"));
  expect(found.files.map((file) => file.text)).toEqual(["proj rules"]);
});

test("a chat in the filesystem root checks no files", () => {
  const exists = spyOn(fs, "existsSync");
  try {
    expect(findInstructionFiles("/", home)).toEqual({ stop: "/", files: [], skipped: [] });
    expect(exists.mock.calls.map((call) => call[0])).not.toContain("/AGENTS.md");
  } finally {
    exists.mockRestore();
  }
});

test("the same real file loads once; a link out of the repository is skipped", () => {
  const root = join(home, "links");
  mkdirSync(join(root, ".git"), { recursive: true });
  put(join(root, "AGENTS.md"), "shared");
  mkdirSync(join(root, "a", "b"), { recursive: true });
  symlinkSync(join(root, "AGENTS.md"), join(root, "a", "CLAUDE.md"));
  put(join(base, "outside.md"), "secret elsewhere");
  symlinkSync(join(base, "outside.md"), join(root, "a", "b", "AGENTS.md"));
  const found = findInstructionFiles(join(root, "a", "b"), home);
  expect(found.files.map((file) => file.text)).toEqual(["shared"]);
  expect(found.skipped).toEqual([{ path: join(root, "a", "b", "AGENTS.md"), reason: `points outside ${join(root, "a", "b")}` }]);
});

test("a link stays in its own folder: a chat can't reach a file beside it", () => {
  const root = join(home, "beside");
  mkdirSync(join(root, ".git"), { recursive: true });
  put(join(root, "deploy", "prod.key"), "PRIVATE KEY");
  mkdirSync(join(root, "pkg"), { recursive: true });
  symlinkSync("../deploy/prod.key", join(root, "pkg", "AGENTS.md"));
  const found = findInstructionFiles(join(root, "pkg"), home);
  expect(found.files).toEqual([]);
  expect(found.skipped).toEqual([{ path: join(root, "pkg", "AGENTS.md"), reason: `points outside ${join(root, "pkg")}` }]);
});

test("a link to a file hidden from chats is skipped", () => {
  const fakeHome = join(base, "hidehome");
  mkdirSync(join(fakeHome, ".git"), { recursive: true });
  put(join(fakeHome, ".desk-x", "credentials.json"), '{"key":"sk-secret"}');
  put(join(fakeHome, "sub", ".env"), "OPENAI_API_KEY=sk-live");
  symlinkSync(join(".desk-x", "credentials.json"), join(fakeHome, "AGENTS.md"));
  symlinkSync(".env", join(fakeHome, "sub", "AGENTS.md"));
  const savedHome = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    const found = findInstructionFiles(join(fakeHome, "sub"), fakeHome);
    expect(found.files).toEqual([]);
    expect(found.skipped.map((file) => file.reason)).toEqual(["hidden from chats", "hidden from chats"]);
  } finally {
    process.env.HOME = savedHome;
  }
});

test("a folder whose name starts with two dots is inside the repository", () => {
  const root = join(home, "dots");
  mkdirSync(join(root, ".git"), { recursive: true });
  put(join(root, "..notes", "AGENTS.md"), "dotted");
  const found = findInstructionFiles(join(root, "..notes"), home);
  expect(found.files.map((file) => file.text)).toEqual(["dotted"]);
});

test("too big, empty and non-UTF-8 files are skipped with reasons; loaded files carry a hash", () => {
  const root = join(home, "skips");
  mkdirSync(join(root, ".git"), { recursive: true });
  put(join(root, "AGENTS.md"), "x".repeat(256 * 1024 + 1));
  put(join(root, "a", "AGENTS.md"), "  \n");
  put(join(root, "a", "b", "AGENTS.md"), new Uint8Array([0x68, 0xff, 0xfe]));
  put(join(root, "a", "b", "c", "AGENTS.md"), "good");
  const found = findInstructionFiles(join(root, "a", "b", "c"), home);
  expect(found.skipped.map((file) => file.reason)).toEqual(["over 256 KB", "empty", "not UTF-8 text"]);
  const sha = createHash("sha256").update("good").digest("hex");
  const path = join(root, "a", "b", "c", "AGENTS.md");
  expect(found.files).toEqual([{ path, link: path, text: "good", hash: sha }]);
});

test("size and type come from the file opened, and the read stops past 256 KB", () => {
  const root = join(home, "swapped");
  mkdirSync(join(root, ".git"), { recursive: true });
  put(join(root, "AGENTS.md"), "x".repeat(300 * 1024));
  // A file swapped in after the checks: every stat sees a small file, the read meets a big one.
  const small = { isFile: () => true, size: 10 } as fs.Stats;
  const stat = spyOn(fs, "statSync").mockReturnValue(small);
  const fstat = spyOn(fs, "fstatSync").mockReturnValue(small);
  try {
    const found = findInstructionFiles(root, home);
    expect(found.files).toEqual([]);
    expect(found.skipped).toEqual([{ path: join(root, "AGENTS.md"), reason: "over 256 KB" }]);
  } finally {
    stat.mockRestore();
    fstat.mockRestore();
  }
});

test("a file desk can't open is skipped, not thrown", () => {
  if (process.getuid?.() === 0) return;
  const root = join(home, "locked");
  mkdirSync(join(root, ".git"), { recursive: true });
  put(join(root, "AGENTS.md"), "locked away");
  chmodSync(join(root, "AGENTS.md"), 0o000);
  const found = findInstructionFiles(root, home);
  expect(found.skipped).toEqual([{ path: join(root, "AGENTS.md"), reason: "can't be read" }]);
});

test("the caps: 16 KB from one file, 32 KB in all, the farthest folder's file cut first", () => {
  const kb = (n: number, letter: string) => letter.repeat(n * 1024);
  const loaded = capInstructions([
    { path: "/home/AGENTS.md", text: kb(1, "o"), source: "owner" },
    { path: "/repo/AGENTS.md", text: kb(20, "r"), source: "folder" },
    { path: "/repo/pkg/AGENTS.md", text: kb(20, "p"), source: "folder" },
  ]);
  expect(loaded.map((file) => [file.bytes, file.cut])).toEqual([[1024, false], [15 * 1024, true], [16 * 1024, true]]);
  expect(loaded[0]!.text).toBe(kb(1, "o"));
  expect(loaded[1]!.text).toBe(`${kb(15, "r")}\n[cut at 15 KB; the rest is in /repo/AGENTS.md]`);
  expect(loaded[2]!.text).toBe(`${kb(16, "p")}\n[cut at 16 KB; the rest is in /repo/pkg/AGENTS.md]`);
});

test("a file past the total keeps only its note, and a cut never splits a character", () => {
  const loaded = capInstructions([
    { path: "/far.md", text: "é", source: "folder" },
    { path: "/mid.md", text: "a" + "é".repeat(10_000), source: "folder" },
    { path: "/near.md", text: "n".repeat(16 * 1024), source: "folder" },
  ]);
  expect(loaded[1]!.bytes).toBe(16 * 1024 - 1);
  expect(loaded[1]!.text.startsWith("a" + "é".repeat(8 * 1024 - 1) + "\n[cut")).toBe(true);
  expect(loaded[1]!.text).not.toContain("\uFFFD");
  expect(loaded[0]).toEqual({ path: "/far.md", source: "folder", text: "[cut at 0 KB; the rest is in /far.md]", bytes: 0, cut: true });
});
