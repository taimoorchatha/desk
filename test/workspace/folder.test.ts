// The folder check for a chat's workspace: what the owner may pick, and the
// longer list of refusals for a move the model proposes.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { config } from "../../src/config.ts";
import * as sandbox from "../../src/sandbox/index.ts";
import { checkFolder, checkoutOf } from "../../src/workspace/folder.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "wsfolder-")));
const home = join(base, "home");
const ws = join(home, "ws");
const tools = join(base, "tools");
const dotfiles = join(base, "dotfiles");
const programs = join(base, "programs");
const checkout = resolve(import.meta.dir, "../..");
const onMac = process.platform === "darwin";
const saved = { home: process.env.HOME, path: process.env.PATH, readable: config.readable, deskHome: config.home };
const OVERRIDE = "\u202e";

beforeAll(() => {
  const folders = [
    join(ws, "sub"),
    join(ws, ".GIT", "objects"),
    join(ws, `${OVERRIDE}hss.`),
    join(home, ".ssh"),
    join(home, ".desk", "x"),
    join(home, "Library", "LaunchAgents"),
    join(home, "Applications", "Tool.app"),
    join(home, "bin"),
    join(programs, "bin"),
    join(tools, "bin"),
    join(dotfiles, "aws"),
    join(base, "desk-home"),
    join(base, "line\nbreak"),
  ];
  for (const folder of folders) mkdirSync(folder, { recursive: true });
  writeFileSync(join(ws, "file.txt"), "x");
  symlinkSync(join(base, "line\nbreak"), join(ws, "plain-link"));
  symlinkSync(join(dotfiles, "aws"), join(home, ".aws"));
  process.env.HOME = home;
  // An empty and a relative entry name no folder, as in a shell.
  process.env.PATH = [join(programs, "bin"), "", "sub"].join(delimiter);
  config.readable = [join(tools, "bin")];
  config.home = join(base, "desk-home");
});

afterAll(() => {
  process.env.HOME = saved.home;
  process.env.PATH = saved.path;
  config.readable = saved.readable;
  config.home = saved.deskHome;
  rmSync(base, { recursive: true, force: true });
});

const sharedRefusal = (folder: string) =>
  `${folder} is shared with other programs or chats (temp files, sockets, devices, processes, disks), so only the owner can move this chat there, from the chat header.`;

function problem(input: string, from?: string, forModel = false): string | undefined {
  const checked = checkFolder(input, from, { forModel });
  return "problem" in checked ? checked.problem : undefined;
}

test("a relative path is refused without a base and resolves against one; the answer is the real path", () => {
  expect(problem("sub")).toBe('workspace must be an absolute path, got "sub"');
  expect(checkFolder("sub", ws)).toEqual({ folder: join(ws, "sub") });
  expect(checkFolder("../sub/.", join(ws, "sub"))).toEqual({ folder: join(ws, "sub") });
  symlinkSync(join(ws, "sub"), join(ws, "sub-link"));
  expect(checkFolder(join(ws, "sub-link"))).toEqual({ folder: join(ws, "sub") });
});

test("a file, a missing folder, / and home are refused", () => {
  expect(problem(join(ws, "file.txt"))).toBe(`${join(ws, "file.txt")} is not an existing folder`);
  expect(problem("nope", ws)).toBe(`${join(ws, "nope")} is not an existing folder`);
  expect(problem("/")).toBe("/ can't be a workspace: it is / or your home folder");
  expect(problem(home)).toBe(`${home} can't be a workspace: it is / or your home folder`);
  expect(problem("..", ws)).toContain("home folder");
});

test.skipIf(!onMac)("home through the data volume, or in another letter case, is still home", () => {
  expect(problem(join("/System/Volumes/Data", home))).toContain("home folder");
  expect(problem(home.toUpperCase())).toContain("home folder");
});

test("DESK_HOME, a folder inside ~/.desk and a folder holding one are refused", () => {
  expect(problem(config.home)).toContain("which desk keeps hidden");
  expect(problem(join(home, ".desk", "x"))).toContain("which desk keeps hidden");
  expect(problem(base)).toContain("which desk keeps hidden");
});

test("a folder inside a git folder, in any letter case, and a protected folder are refused", () => {
  const inGit = join(ws, ".GIT", "objects");
  expect(problem(inGit)).toBe(`${inGit} is inside a git folder's internals; pick the project folder`);
  const guardRail = join(checkout, "src", "sandbox");
  expect(problem(guardRail)).toBe(`${guardRail} is protected by desk, so nothing in it could be written`);
});

// isProtected also matches by name (.env* files, a stray HEAD). Those rules
// are about files; a folder with such a name is written in like any other.
test("a folder named like a protected file is a workspace like any other", () => {
  const named = [join(ws, "head"), join(ws, "sub", "Head"), join(ws, ".env"), join(ws, ".envs")];
  for (const folder of named) {
    mkdirSync(folder);
    expect(checkFolder(folder)).toEqual({ folder });
  }
  // A link into a guard rail is still refused, as where it leads.
  const guardRail = join(checkout, "src", "sandbox");
  symlinkSync(guardRail, join(ws, "head", "rails"));
  expect(problem(join(ws, "head", "rails"))).toBe(`${guardRail} is protected by desk, so nothing in it could be written`);
});

test("control and invisible characters are refused, in the typed path and in a link's target", () => {
  const unseen = "a folder path can't hold control or invisible characters";
  expect(problem(`${ws}\nsub`)).toBe(unseen);
  expect(problem(join(ws, `${OVERRIDE}hss.`))).toBe(unseen);
  expect(problem(`${ws}/sub\u200b`)).toBe(unseen);
  // The typed path is clean; the folder it links to isn't.
  expect(problem(join(ws, "plain-link"))).toBe(unseen);
});

test("the model can't move into folders whose files run outside the sandbox; the owner can", () => {
  const ownerOnly = [
    join(home, ".ssh"),
    // Where a dot-entry really lives, and a folder that holds it.
    join(dotfiles, "aws"),
    dotfiles,
    // What commands may only read, and a folder that holds it.
    join(tools, "bin"),
    tools,
    checkout,
    join(checkout, "src", "tools"),
    dirname(checkout),
    // Where programs live: a folder on desk's PATH and a folder that holds it,
    // and ~/bin, which a service's PATH leaves out.
    join(programs, "bin"),
    programs,
    join(home, "bin"),
  ];
  if (onMac) ownerOnly.push(join(home, "Library", "LaunchAgents"), join(home, "Applications", "Tool.app"));
  // The fixed system folders, on no PATH here, where this machine has them.
  const system = ["/usr/local/bin", "/opt/homebrew", "/Applications"].filter((folder) => existsSync(folder) && realpathSync(folder) === folder);
  ownerOnly.push(...system);
  for (const folder of ownerOnly) {
    const refusal = `${folder} holds settings or programs that run outside desk's sandbox, so only the owner can move this chat there, from the chat header.`;
    expect(problem(folder, ws, true)).toBe(refusal);
    expect(checkFolder(folder, ws)).toEqual({ folder });
  }
  // ws sits in tmpdir(), which the model is refused as a whole (the last test).
  const noShared = spyOn(sandbox, "sharedFolders").mockReturnValue([]);
  try {
    expect(checkFolder("sub", ws, { forModel: true })).toEqual({ folder: join(ws, "sub") });
  } finally {
    noShared.mockRestore();
  }
});

test("a compiled desk has no checkout to refuse", () => {
  expect(checkoutOf("/$bunfs/root")).toEqual([]);
  expect(checkoutOf(join(checkout, "src", "workspace"))).toEqual([checkout]);
});

// docs/security/audit.md B-4. TMPDIR points at a folder of the test's own, so
// its chat temp folders and the folder holding it are known.
test("nobody gets tmpdir() or a folder holding it; the model gets nothing in a shared folder, tmpdir() included", () => {
  const outer = join(base, "outer");
  const temp = join(outer, "temp");
  for (const name of ["desk-thread1/sub", "project"]) mkdirSync(join(temp, name), { recursive: true });
  const savedTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  try {
    for (const folder of [temp, outer]) {
      expect(problem(folder)).toBe(`${folder} can't be a workspace: it holds ${temp}, where programs and chats keep their temp files`);
    }
    // Another chat's temp folder, a plain folder in tmpdir() (on Linux that is
    // /tmp, where ssh-agent keeps its socket), and the shared folders where
    // this machine has them. Only the owner may pick one.
    const inTemp = [join(temp, "desk-thread1"), join(temp, "desk-thread1", "sub"), join(temp, "project")];
    // A system temp folder holding this TMPDIR (on Linux CI, /tmp) is refused to
    // everyone, as the loop above checks, so it has no shared-folder message.
    const holdsTemp = (folder: string) => temp.startsWith(`${folder}/`);
    const systemTemp = [realpathSync("/tmp"), realpathSync("/var/tmp")].filter((folder) => !holdsTemp(folder));
    const shared = [...inTemp, ...systemTemp];
    const cachesBesideTemp = join(dirname(realpathSync(savedTmpdir ?? "/tmp")), "C");
    if (onMac && existsSync(cachesBesideTemp)) shared.push(cachesBesideTemp);
    for (const folder of shared) {
      expect(problem(folder, ws, true)).toBe(sharedRefusal(folder));
      expect(checkFolder(folder, ws)).toEqual({ folder });
    }
  } finally {
    if (savedTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmpdir;
  }
});

// bwrap gives commands their own /dev and /proc. The real ones, bound in as a
// workspace, would hold the owner's terminals and every process's environment.
test("the model can't move into /dev or /proc; the owner can", () => {
  const special = ["/dev", "/dev/fd", "/proc", "/proc/self"].filter(existsSync).map((folder) => realpathSync(folder));
  for (const folder of special) {
    expect(problem(folder, ws, true)).toBe(sharedRefusal(folder));
    expect(checkFolder(folder, ws)).toEqual({ folder });
  }
});
