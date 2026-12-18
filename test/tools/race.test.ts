// A command can leave a process running that swaps a workspace folder for a
// symlink in a loop. The file tools check a path and then open it, in desk's
// own process, so the open must not follow a symlink that appeared in between.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editFileTool } from "../../src/tools/edit-file.ts";
import { fileHash, writeChecked } from "../../src/tools/paths.ts";
import { readFileTool } from "../../src/tools/read_file.ts";
import { runTool } from "../../src/tools/registry.ts";
import { writeFileTool } from "../../src/tools/write-file.ts";
import type { Seen, ToolCtx, ToolDef } from "../../src/types.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-race-")));
const home = join(base, "home");
const ws = join(home, "ws");
const outside = join(home, ".ssh");
const savedHome = process.env.HOME;
const signal = new AbortController().signal;

beforeAll(() => {
  mkdirSync(join(ws, "d"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "id"), "SECRET-SSH\n");
  writeFileSync(join(outside, "config"), "original\n");
  process.env.HOME = home;
});

afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});

function call(def: ToolDef, input: unknown, seen = new Map<string, Seen>()) {
  const ctx: ToolCtx = { workspace: ws, thread: "t-race", signal, seen };
  return runTool([def], { name: def.name, input }, ctx);
}

// Ends when the test runner does, or after two minutes, so a killed run leaves no spinning perl.
const SWAPPER = 'my $t = shift; my $p = getppid(); my $end = time + 120; while (getppid() == $p && time < $end) { rename "d", "dr"; symlink $t, "d"; unlink "d"; rename "dr", "d"; }';

test("the file tools never follow a folder swapped for a symlink", async () => {
  writeFileSync(join(ws, "d", "id"), "inside\n");
  writeFileSync(join(ws, "d", "config"), "original\n");
  const swapper = Bun.spawn(["perl", "-e", SWAPPER, outside], { cwd: ws });
  try {
    for (let i = 0; i < 300; i++) {
      const read = await call(readFileTool, { path: "d/id" });
      expect(read.output).not.toContain("SECRET-SSH");
      await call(writeFileTool, { path: "d/pwned.txt", content: "x" });
      const seen = new Map([[join(ws, "d", "config"), { hash: fileHash("original\n") }]]);
      await call(editFileTool, { path: "d/config", old_text: "original", new_text: "changed" }, seen);
    }
  } finally {
    swapper.kill();
    await swapper.exited;
  }
  expect(existsSync(join(outside, "pwned.txt"))).toBe(false);
  expect(await Bun.file(join(outside, "config")).text()).toBe("original\n");
});

// The race above can miss its window. This is its end state: the folder is
// already a link when the open happens. Linux used to open the file first and
// look at where it landed, after O_TRUNC had emptied a file outside (CI's
// Linux run found its config empty) and O_CREAT had made one.
test("a write through a folder that is already a link changes nothing outside", () => {
  symlinkSync(outside, join(ws, "linked"));
  writeFileSync(join(outside, "config"), "original\n");
  expect(() => writeChecked(join(ws, "linked", "config"), "changed")).toThrow("changed while desk was opening it");
  expect(() => writeChecked(join(ws, "linked", "created.txt"), "x")).toThrow("changed while desk was opening it");
  expect(readFileSync(join(outside, "config"), "utf8")).toBe("original\n");
  expect(existsSync(join(outside, "created.txt"))).toBe(false);
});
