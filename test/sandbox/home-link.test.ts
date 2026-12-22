// A home folder reached through a symlink (#100): /home/me -> /local/home/me,
// or /home -> /local/home. bwrap can't make a mount point under a link whose
// target it hasn't mounted, so every path it binds must be the real one. The
// sandbox must still hide the same files, by whichever name a command uses.
// The links sit in desk's checkout, not the temp folder: bwrap covers the temp
// folder with a tmpfs, which would take a link there away before it mattered.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { config, userHome } from "../../src/config.ts";
import { defaultPolicy, sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "./required.ts";

const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-home-link-")));
const checkout = resolve(import.meta.dir, "../..");
const homeLink = join(checkout, `.test-home-link-${process.pid}`);
const parentLink = join(checkout, `.test-home-parent-link-${process.pid}`);
const savedHome = process.env.HOME;
const savedHide = config.hide;
const savedReadable = config.readable;
let tmp = "";

// The home is a link itself, or sits in a folder that is one.
const layouts = [
  { name: "home is a symlink", real: join(base, "real-home"), given: homeLink },
  { name: "home's parent is a symlink", real: join(base, "real-parent", "me"), given: join(parentLink, "me") },
];

beforeAll(() => {
  for (const layout of layouts) {
    const home = layout.real;
    mkdirSync(join(home, ".bun"), { recursive: true });
    mkdirSync(join(home, "tools"));
    mkdirSync(join(home, "ws"));
    writeFileSync(join(home, ".bun", "marker"), "BUN-MARKER");
    writeFileSync(join(home, ".bun", "token"), "HIDDEN-TOKEN");
    writeFileSync(join(home, "tools", "tool"), "TOOL-MARKER");
    writeFileSync(join(home, "secret.txt"), "HOME-SECRET");
    writeFileSync(join(home, "ws", ".env"), "ENV-SECRET");
  }
  symlinkSync(layouts[0]!.real, homeLink);
  symlinkSync(join(base, "real-parent"), parentLink);
  tmp = threadTempDir(`t-home-link-${process.pid}`);
});

afterAll(() => {
  process.env.HOME = savedHome;
  config.hide = savedHide;
  config.readable = savedReadable;
  rmSync(homeLink, { force: true });
  rmSync(parentLink, { force: true });
  rmSync(base, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

type Layout = (typeof layouts)[number];

// The owner's DESK_HIDE and DESK_READABLE are given through the link, as a
// shell's ~ would expand them.
function run(layout: Layout, command: string): Promise<{ code: number | null; output: string }> {
  process.env.HOME = layout.given;
  config.hide = [join(layout.given, ".bun", "token")];
  config.readable = [join(layout.given, "tools")];
  const ws = join(layout.real, "ws");
  const env = { PATH: process.env.PATH!, HOME: layout.given, TMPDIR: tmp };
  const child = sandboxedSpawn(["/bin/sh", "-c", command], defaultPolicy(ws, tmp, false), { cwd: ws, env });
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  return new Promise((resolve) => child.once("close", (code) => resolve({ code, output })));
}

describe("userHome", () => {
  test("is the home folder's real path", () => {
    for (const layout of layouts) {
      process.env.HOME = layout.given;
      expect(userHome()).toBe(layout.real);
    }
  });
});

for (const layout of layouts) {
  describe.skipIf(noSandbox)(`the sandbox when ${layout.name}`, () => {
    test("a command reads the toolchain and readable folders by both names and writes the workspace", async () => {
      const reads = ["$HOME/.bun/marker", join(layout.real, ".bun/marker"), "$HOME/tools/tool", join(layout.real, "tools/tool")];
      const result = await run(layout, `cat ${reads.join(" ")} && echo made > made.txt`);
      expect(result).toEqual({ code: 0, output: "BUN-MARKERBUN-MARKERTOOL-MARKERTOOL-MARKER" });
      expect(existsSync(join(layout.real, "ws", "made.txt"))).toBe(true);
    });

    test("the rest of home stays unreadable by both names", async () => {
      for (const home of [layout.given, layout.real]) {
        const result = await run(layout, `cat ${join(home, "secret.txt")}`);
        expect(result.output).not.toContain("HOME-SECRET");
        expect(result.code).not.toBe(0);
      }
    });

    test("a hidden file inside a readable folder stays hidden by both names", async () => {
      for (const home of [layout.given, layout.real]) {
        const result = await run(layout, `cat ${join(home, ".bun", "token")}`);
        expect(result.output).not.toContain("HIDDEN-TOKEN");
      }
    });

    test("the workspace's .env stays unreadable", async () => {
      const result = await run(layout, "cat .env");
      expect(result.output).not.toContain("ENV-SECRET");
    });
  });
}
