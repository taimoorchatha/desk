import { expect, test } from "bun:test";
import type { Unrecorded } from "../../src/permissions/risk-files.ts";
import { riskOf } from "../../src/permissions/risk.ts";

// L7: what checkpoints don't keep (docs/spec/yolo.md). Pure text: the
// workspace below is a name, never a folder on disk.
const FILES: Unrecorded = { workspace: "/w/app", home: "/home/me", paths: [".git", "data", "debug.log", "src/gen", "vendor/lib"] };
const L7 = (command: string, files = FILES) => riskOf(command, false, files).filter((flag) => flag.rule === "L7");

function expectFlagged(commands: string[], files = FILES) {
  for (const command of commands) expect([command, L7(command, files).length]).toEqual([command, 1]);
}

function expectPasses(commands: string[], files = FILES) {
  for (const command of commands) expect([command, L7(command, files)]).toEqual([command, []]);
}

test("a change to a path checkpoints don't keep asks, and says which", () => {
  expect(L7("rm -rf data")[0]?.reason).toBe("changes `data`, which checkpoints don't keep (git-ignored, a nested repo, or .git), so rewind can't bring it back");
  expectFlagged(["mv data/a b", ": > data/db.sqlite", "echo x >| debug.log", "make &> debug.log", "truncate -s 0 data/x", "shred -u debug.log"]);
  expectFlagged(["dd if=/dev/zero of=data/x", "cp a.txt data/a.txt", "ln -sf a src/gen/b", "rm -rf .git/objects", "rm -r .git", "sudo rm vendor/lib/x"]);
  expectFlagged(["rm -rf ./data/", "rm /w/app/debug.log", "rm ../app/data/x", "rm ~/../../w/app/debug.log"]);
});

test("a folder holding an entry, or a glob that can match one, asks too", () => {
  expectFlagged(["rm -r src", "mv vendor old", "rm -rf .", "rm *.log", "rm data/*", "rm src/g?n/x", "rm deb[u]g.log", "mv * ../x"]);
  expectPasses(["rm *.o", "rm src/*.ts", "rm vendor/*.md", "rm g*"]);
});

test("paths checkpoints keep, writes outside the workspace and appends pass", () => {
  expectPasses(["rm -rf dist", "rm src/app.ts", "mv a b", "cp data.txt b", "ln -s data x", "echo x >> debug.log", "echo x > /tmp/y"]);
  expectPasses(["cat data/x", "ls data", "grep -r x data", "rm -rf /tmp/data", "make 2> /dev/null", "cp data/a b", "git status"]);
});

test("cd and pushd are followed, from every folder the shell may be in", () => {
  expectFlagged(["cd data && rm x", "cd src; rm -rf gen", "pushd vendor && rm -rf lib", "cd /w/app/data && rm x", "(cd data; rm x)"]);
  expectFlagged(["cd /tmp && rm -rf data", "cd ~ && cd /w/app && rm debug.log", "bash -c 'cd data && rm x'"]);
  expectPasses(["cd src && rm app.ts", "cd /tmp && rm x", "cd data && ls"]);
});

test("after a cd desk can't follow, or with a path built while the command runs, every change asks", () => {
  const unknown = "changes `x`, a path desk can't pin down, and some files here aren't in checkpoints";
  expect(L7("cd $DIR && rm x")[0]?.reason).toBe(unknown);
  expectFlagged(["cd `pwd`/data && rm x", "cd */ && rm x", "mv a $DEST", "echo x > \"$OUT\"", "cp a {b,c}"]);
  expectPasses(["cd $DIR && ls", "echo $HOME"]);
});

test("past 1,000 entries every change asks, and nothing else does", () => {
  const tooMany: Unrecorded = { ...FILES, paths: "too many" };
  expect(L7("rm src/app.ts", tooMany)[0]?.reason).toBe("too many unrecorded files to check");
  expectFlagged(["mv a b", "cp a b", "echo x > out.txt", "truncate -s 0 a"], tooMany);
  expectPasses(["ls", "cat a", "echo x >> log", "make"], tooMany);
});

test("where the filesystem ignores letter case, so does the match", () => {
  const caseless: Unrecorded = { ...FILES, ignoreCase: true };
  expectFlagged(["rm -rf DATA", "rm Debug.LOG", "cd Data && rm x", "rm /W/App/data/x", "rm *.LOG"], caseless);
  expectPasses(["rm -rf DATA", "rm Debug.LOG", "cd Data && rm x"]);
});

test("L7 runs only when the step listed what checkpoints don't keep", () => {
  expect(riskOf("rm -rf data")).toEqual([]);
});

test("known misses: a program that changes files without being listed, or paths another program hands it", () => {
  expectPasses(["sed -i s/a/b/ data/x", "tee data/x < a", "find data | xargs rm", "python3 -c \"open('data/x','w')\"", "cp -t data a"]);
});
