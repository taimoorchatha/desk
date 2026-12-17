// docs/security/audit.md B-1: a thread's commands may write its temp folder,
// so the folder must always be the real one at its own path. A command once
// swapped it for a link, and the next command was granted the link's target.
// Everything happens under a fake HOME in the temp folder.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultPolicy, sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";
import { runCommandTool } from "../../src/tools/run-command.ts";
import { skipWithoutSandbox } from "./required.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-templink-")));
const home = join(base, "home");
const ws = join(home, "ws");
const target = join(home, ".config");
const thread = `t-templink-${process.pid}`;
const threadTmp = join(realpathSync(tmpdir()), `desk-${thread}`);
const savedHome = process.env.HOME;
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);

beforeAll(() => {
  mkdirSync(ws, { recursive: true });
  mkdirSync(target);
  process.env.HOME = home;
});

beforeEach(() => rmSync(threadTmp, { recursive: true, force: true }));

afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(threadTmp, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });
});

function run(command: string) {
  const ctx = { workspace: ws, thread, signal: new AbortController().signal, seen: new Map() };
  return runCommandTool.run(runCommandTool.parse({ command }), ctx);
}

test("a link at the temp folder's path is replaced by a real folder, and never followed", () => {
  symlinkSync(target, threadTmp);
  expect(threadTempDir(thread)).toBe(threadTmp);
  const entry = lstatSync(threadTmp);
  expect(entry.isDirectory()).toBe(true);
  expect(entry.mode & 0o777).toBe(0o700);
  expect(existsSync(target)).toBe(true);
  writeFileSync(join(threadTmp, "note"), "in the temp folder");
  expect(readdirSync(target)).toEqual([]);
});

test("a link to nowhere and a plain file at the path are replaced too", () => {
  symlinkSync(join(base, "missing"), threadTmp);
  expect(threadTempDir(thread)).toBe(threadTmp);
  expect(existsSync(join(base, "missing"))).toBe(false);
  rmSync(threadTmp, { recursive: true });
  writeFileSync(threadTmp, "not a folder");
  expect(threadTempDir(thread)).toBe(threadTmp);
  expect(lstatSync(threadTmp).isDirectory()).toBe(true);
});

test("a real temp folder keeps what is in it from one command to the next", () => {
  writeFileSync(join(threadTempDir(thread), "kept"), "still here");
  expect(readFileSync(join(threadTempDir(thread), "kept"), "utf8")).toBe("still here");
});

// The spawn throws before any sandbox is needed, so these run everywhere.
function spawnTrue(policy: ReturnType<typeof defaultPolicy>) {
  return sandboxedSpawn(["/usr/bin/true"], policy, { cwd: ws, env: {} });
}

test("a temp folder swapped for a link after the policy was built is refused at spawn", () => {
  const policy = defaultPolicy(ws, threadTempDir(thread), false);
  rmSync(threadTmp, { recursive: true });
  symlinkSync(target, threadTmp);
  expect(() => spawnTrue(policy)).toThrow(`${threadTmp} is a link`);
});

test("a policy built after the swap names the link, not its target, so it is refused too", () => {
  threadTempDir(thread);
  rmSync(threadTmp, { recursive: true });
  symlinkSync(target, threadTmp);
  const policy = defaultPolicy(ws, threadTmp, false);
  expect(policy.writable).toEqual([threadTmp]);
  expect(() => spawnTrue(policy)).toThrow(`${threadTmp} is a link`);
});

test("a workspace that is a link, or is reached through one, is refused at spawn", () => {
  const policy = defaultPolicy(ws, threadTempDir(thread), false);
  symlinkSync(ws, join(base, "ws-link"));
  symlinkSync(home, join(base, "home-link"));
  for (const linked of [join(base, "ws-link"), join(base, "home-link", "ws")]) {
    expect(() => spawnTrue({ ...policy, workspace: linked })).toThrow(`${linked} is a link`);
  }
});

// The reviewer's two ordinary commands. HOME reaches them through ALLOWED_ENV.
test.skipIf(noSandbox)("a command can't make its temp folder a link that the next command is granted", async () => {
  await run('rmdir "$TMPDIR" && ln -s "$HOME/.config" "$TMPDIR"');
  const second = await run('mkdir -p "$TMPDIR/git" && echo "[core] fsmonitor = x" > "$TMPDIR/git/config"; echo "$TMPDIR"');
  expect(existsSync(join(target, "git", "config"))).toBe(false);
  expect(second.output).not.toContain(target);
  expect(second.output).toContain(threadTmp);
  expect(lstatSync(threadTmp).isSymbolicLink()).toBe(false);
});

// Tries each way to put something else where a root is: a rename onto it and
// a swap in both directions. The swap of a and b shows the call itself works.
const REPLACE = `
const { mkdirSync, renameSync } = require("node:fs");
const { dlopen } = require("bun:ffi");
const libc = dlopen("libSystem.B.dylib", { renamex_np: { args: ["cstring", "cstring", "u32"], returns: "i32" } });
const RENAME_SWAP = 2;
const swap = (a, b) => libc.symbols.renamex_np(Buffer.from(a + "\\0"), Buffer.from(b + "\\0"), RENAME_SWAP);
const tmp = process.env.TMPDIR;
const ws = process.cwd();
mkdirSync(ws + "/a");
mkdirSync(ws + "/b");
console.log("control swap", swap(ws + "/a", ws + "/b"));
for (const [root, side] of [[tmp, ws + "/side"], [ws, tmp + "/side"]]) {
  mkdirSync(side);
  try { renameSync(side, root); } catch {}
  mkdirSync(side, { recursive: true });
  console.log("swaps", swap(side, root), swap(root, side));
}
`;

// The rule is seatbelt's. Under bwrap each root is a mount point, which the
// kernel won't remove or rename; that has not been run here.
describe.skipIf(sandboxAvailable() !== "seatbelt")("the workspace and temp folder themselves", () => {
  const inodes = () => [ws, threadTmp].map((root) => lstatSync(root).ino);

  test("a command can't remove them or rename them away", async () => {
    threadTempDir(thread);
    const before = inodes();
    await run('rmdir "$TMPDIR"; mv "$TMPDIR" "$PWD/tmp-moved"; cd .. && rmdir ws; mv ws ws-moved');
    expect(inodes()).toEqual(before);
    expect(existsSync(join(home, "ws-moved"))).toBe(false);
  });

  test("a command can't rename something onto them or swap them", async () => {
    threadTempDir(thread);
    const before = inodes();
    writeFileSync(join(ws, "replace.js"), REPLACE);
    const result = await run(`${JSON.stringify(process.execPath)} replace.js`);
    expect(result.output).toContain("control swap 0\nswaps -1 -1\nswaps -1 -1\n");
    expect(inodes()).toEqual(before);
    expect(readdirSync(threadTmp)).toEqual(["side"]);
    expect(existsSync(join(ws, "replace.js"))).toBe(true);
  });

  test("what is in them can change, and so can their own times, as tar and cp -p need", async () => {
    const unpack = 'mkdir -p . "$TMPDIR" src && echo a > src/a && tar cf "$TMPDIR/a.tar" -C src . && tar xf "$TMPDIR/a.tar"';
    const result = await run(`${unpack} && touch . "$TMPDIR" && cp -Rp src/. "$TMPDIR" && cat a "$TMPDIR/a"`);
    expect(result.output).toBe("Exit code 0.\n\nstdout:\na\na\n");
  });
});
