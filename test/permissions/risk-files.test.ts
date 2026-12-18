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
  expect(L7("rm -rf data")[0]?.reason).toBe("changes `data`, which checkpoints don't keep (a nested repo, .git, .env files, or a folder desk skips such as node_modules, build or dist), so rewind can't bring it back");
  expectFlagged(["mv data/a b", ": > data/db.sqlite", "echo x >| debug.log", "make &> debug.log", "truncate -s 0 data/x", "shred -u debug.log"]);
  expectFlagged(["dd if=/dev/zero of=data/x", "cp a.txt data/a.txt", "ln -sf a src/gen/b", "rm -rf .git/objects", "rm -r .git", "sudo rm vendor/lib/x"]);
  expectFlagged(["rm -rf ./data/", "rm /w/app/debug.log", "rm ../app/data/x", "rm ~/../../w/app/debug.log"]);
  expectFlagged(["echo x >& data/db.sqlite", "make >&debug.log"]);
});

test("a folder holding an entry, or a glob that can match one, asks too", () => {
  expectFlagged(["rm -r src", "mv vendor old", "rm -rf .", "rm *.log", "rm data/*", "rm src/g?n/x", "rm deb[u]g.log", "mv * ../x"]);
  expectPasses(["rm *.o", "rm src/*.ts", "rm vendor/*.md", "rm g*"]);
});

test("a program named in another letter case changes the path all the same", () => {
  expectFlagged(["RM -rf data", "MV data x", "Truncate -s 0 data/x", "SUDO rm debug.log"]);
});

test("paths checkpoints keep, writes outside the workspace and appends pass", () => {
  expectPasses(["rm -rf dist", "rm src/app.ts", "mv a b", "cp data.txt b", "ln -s data x", "echo x >> debug.log", "echo x > /tmp/y"]);
  expectPasses(["cat data/x", "ls data", "grep -r x data", "rm -rf /tmp/data", "make 2> /dev/null", "cp data/a b", "git status"]);
  expectPasses(["make 2>&1", "echo x >&2", "exec 3>&-", "echo x >&1-"]);
});

test("cd and pushd are followed, from every folder the shell may be in", () => {
  expectFlagged(["cd data && rm x", "cd src; rm -rf gen", "pushd vendor && rm -rf lib", "cd /w/app/data && rm x", "(cd data; rm x)"]);
  expectFlagged(["cd /tmp && rm -rf data", "cd ~ && cd /w/app && rm debug.log", "bash -c 'cd data && rm x'"]);
  expectPasses(["cd src && rm app.ts", "cd /tmp && rm x", "cd data && ls"]);
});

test("after a cd desk can't follow, eval's among them, or with a path desk can't pin down, every change asks", () => {
  const unknown = "changes `x`, a path desk can't pin down, and some files here aren't in checkpoints";
  expect(L7("cd $DIR && rm x")[0]?.reason).toBe(unknown);
  expectFlagged(["cd `pwd`/data && rm x", "cd */ && rm x", "mv a $DEST", "echo x > \"$OUT\"", "cp a {b,c}"]);
  expectFlagged(["eval cd data; rm db.sqlite", "eval 'cd data' && rm x", "rm ~+/data/x", "cd ~+/data && rm x", "cd ~- && rm x", "echo x > ~bob/y"]);
  expectPasses(["cd $DIR && ls", "echo $HOME", "eval make; rm -rf dist", "cd ~ && rm x"]);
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

test("past eight folders, 2,000 lookups or 50,000 glob tests in one line, a change asks", () => {
  expect(L7("cd a; cd b; cd c; cd d; rm x")[0]?.reason).toBe("changes `x`, a path desk can't pin down, and some files here aren't in checkpoints");
  expectPasses(["cd a; cd b; cd c; rm x", `rm${" x".repeat(2000)}`]);
  expect(L7(`rm${" x".repeat(2001)}`)[0]?.reason).toBe("too many paths to check");
});

// The model chooses the line, and L7 runs on desk's one event loop.
test("a long line of folders and paths against a full list is checked in milliseconds", () => {
  const full: Unrecorded = { ...FILES, paths: [".git", ...Array.from({ length: 999 }, (_, at) => `src/gen/part${at}/out`)] };
  const many = (count: number, path: (at: number) => string) => Array.from({ length: count }, (_, at) => path(at)).join(" ");
  const lines = [`${many(18, (at) => `cd d${at};`)} rm x`, `cd a; cd b; cd c; rm ${many(1800, (at) => `f${at}`)}`, `rm ${many(700, (at) => `src/gen/*/${at}`)}`];
  for (const line of lines) {
    const started = performance.now();
    const flags = L7(line.slice(0, 10_000), full);
    expect([line.slice(0, 12), flags.length, performance.now() - started < 100]).toEqual([line.slice(0, 12), 1, true]);
  }
});

test("L7 runs only when the step listed what checkpoints don't keep", () => {
  expect(riskOf("rm -rf data")).toEqual([]);
});

test("known misses: a program that changes files without being listed, paths another program hands it, and a cd a script or CDPATH makes", () => {
  expectPasses(["sed -i s/a/b/ data/x", "tee data/x < a", "find data | xargs rm", "python3 -c \"open('data/x','w')\"", "cp -t data a"]);
  expectPasses([". ./into-data.sh && rm x", "CDPATH=data cd sub && rm x"]);
});
