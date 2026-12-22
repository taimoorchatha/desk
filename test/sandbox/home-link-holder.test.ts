// With $HOME a symlink (<root>/homes/me -> <root>/real/me), the folder that
// holds the link must stay out of reach. A command that could write there
// could swap the link for a folder of its own, with a planted ~/.zshrc that
// the owner's next shell sources. userHome() is the real path (#100), so the
// guards must still name home by the name it was given, too.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config, userHome } from "../../src/config.ts";
import * as sandbox from "../../src/sandbox/index.ts";
import { checkFolder } from "../../src/workspace/folder.ts";
import { skipWithoutSandbox } from "./required.ts";

const kind = sandbox.sandboxAvailable();
const noSandbox = skipWithoutSandbox(kind !== undefined);
const root = realpathSync(mkdtempSync(join(tmpdir(), "desk-home-holder-")));
const realHome = join(root, "real", "me");
const homes = join(root, "homes");
const linkHome = join(homes, "me");
const saved = { home: process.env.HOME, deskHome: config.home, path: process.env.PATH };
let tmp = "";

beforeAll(() => {
  mkdirSync(join(realHome, ".desk"), { recursive: true });
  mkdirSync(join(root, "ws"));
  writeFileSync(join(realHome, ".zshrc"), "ORIGINAL\n");
  mkdirSync(homes);
  symlinkSync(realHome, linkHome);
  process.env.HOME = linkHome;
  // A desk started as a service has a short PATH, with nothing from home on it.
  process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
  config.home = join(userHome(), ".desk");
  tmp = sandbox.threadTempDir(`t-home-holder-${process.pid}`);
});

afterAll(() => {
  process.env.HOME = saved.home;
  process.env.PATH = saved.path;
  config.home = saved.deskHome;
  rmSync(root, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

function linkIsIntact(): boolean {
  const isLink = existsSync(linkHome) && lstatSync(linkHome).isSymbolicLink();
  return isLink && readFileSync(join(linkHome, ".zshrc"), "utf8") === "ORIGINAL\n";
}

test("the folder holding the home link is refused for the owner", () => {
  expect(checkFolder(homes)).toHaveProperty("problem");
});

test("the folder holding the home link is refused for a move the model asks for", () => {
  // As folder.test.ts does: the scenario sits in the temp folder only because tests must.
  const noShared = spyOn(sandbox, "sharedFolders").mockReturnValue([]);
  try {
    expect(checkFolder(homes, undefined, { forModel: true })).toHaveProperty("problem");
  } finally {
    noShared.mockRestore();
  }
});

describe.skipIf(noSandbox)("a sandboxed command", () => {
  test("can't be given the folder holding the home link, so can't replace the link", () => {
    expect(() => sandbox.defaultPolicy(homes, tmp, false)).toThrow("can't be a workspace");
    expect(linkIsIntact()).toBe(true);
  });

  // Seatbelt guards the link on its own too, behind the workspace check
  // (which sandboxedSpawn repeats, so this launches the profile directly): the
  // folders above ~/.desk/permissions.json, by its given name, can't be written.
  test.skipIf(kind !== "seatbelt")("can't remove the home link under seatbelt even with the folder as its workspace", () => {
    const policy = { ...sandbox.defaultPolicy(join(root, "ws"), tmp, false), workspace: homes };
    const argv = ["/bin/sh", "-c", "rm me && mkdir me && echo PLANTED > me/.zshrc"];
    const { command } = sandbox.launchArgv(argv, policy, homes, "seatbelt");
    const env = { PATH: "/usr/bin:/bin", HOME: linkHome, TMPDIR: tmp };
    const result = Bun.spawnSync(command, { cwd: homes, env });
    expect(result.exitCode).not.toBe(0);
    expect(linkIsIntact()).toBe(true);
  });
});
