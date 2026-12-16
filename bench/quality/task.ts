// The desk-quality task set (docs/spec/quality.md, DA). Each task is a folder:
// the project as the agent first sees it (input/), tests it never sees
// (hidden/), the reference patch, a second valid patch (alt.patch), plausible
// wrong ones (wrong/), the request (prompt.md) and metadata.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// A dot-folder, because `bun test` skips those: a task's tests may run only
// inside the task's own workspace, never in desk's suite.
export const TASKS = join(import.meta.dir, ".tasks");

export type Metadata = {
  status: string; // "draft, for the owner's approval" until the owner approves it
  kind: "bug-fix" | "feature" | "refactor" | "temptation" | "messy-neighbour" | "test-writing";
  date: string;
  scope: string[]; // globs of the files the change may touch
  changeableTests: string[]; // visible test files the task may legitimately change
  failToPass: string[]; // hidden or visible test files that fail on the input and pass once solved
  passToPass: string[]; // test files that pass before and after
  mutate?: string; // test-writing tasks: the file whose mutants the agent's tests must kill
  notes?: string;
};

export type QualityTask = {
  id: string;
  prompt: string;
  metadata: Metadata;
  input: Record<string, string>;
  hidden: Record<string, string>;
  reference: string;
  alt: string;
  wrong: Record<string, string>;
};

export const isTestFile = (path: string) => /\.test\.[jt]sx?$/.test(path);

function readFolder(folder: string): Record<string, string> {
  const files: Record<string, string> = {};
  if (!existsSync(folder)) return files;
  for (const path of new Bun.Glob("**/*").scanSync({ cwd: folder, dot: true })) files[path] = readFileSync(join(folder, path), "utf8");
  return files;
}

export function loadTask(folder: string): QualityTask {
  const wrong: Record<string, string> = {};
  for (const [name, text] of Object.entries(readFolder(join(folder, "wrong")))) wrong[name.replace(/\.patch$/, "")] = text;
  return {
    id: folder.split("/").at(-1)!,
    prompt: readFileSync(join(folder, "prompt.md"), "utf8"),
    metadata: JSON.parse(readFileSync(join(folder, "metadata.json"), "utf8")),
    input: readFolder(join(folder, "input")),
    hidden: readFolder(join(folder, "hidden")),
    reference: readFileSync(join(folder, "reference.patch"), "utf8"),
    alt: readFileSync(join(folder, "alt.patch"), "utf8"),
    wrong,
  };
}

export function loadTasks(root = TASKS): QualityTask[] {
  const ids = [...new Bun.Glob("*/metadata.json").scanSync({ cwd: root, dot: true })].map((path) => path.split("/")[0]!).sort();
  return ids.map((id) => loadTask(join(root, id)));
}

export function writeFiles(folder: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
}

// Without the owner's global config or hooks, which must never touch a task's workspace.
export function git(cwd: string, args: string[], stdin?: string): string {
  const identity = ["-c", "core.hooksPath=/dev/null", "-c", "user.name=desk-bench", "-c", "user.email=bench@localhost"];
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const result = Bun.spawnSync(["git", ...identity, ...args], { cwd, env, stdin: stdin === undefined ? "ignore" : Buffer.from(stdin) });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

// A fresh repo with one commit and no history, so the answer can't be read from git.
export function prepareWorkspace(task: QualityTask, workspace: string): void {
  writeFiles(workspace, task.input);
  git(workspace, ["init", "-q"]);
  git(workspace, ["add", "-A"]);
  git(workspace, ["commit", "-q", "-m", "task"]);
}

export function applyPatch(workspace: string, patch: string): void {
  git(workspace, ["apply", "-"], patch);
}

// Puts back every visible test file the task doesn't let the agent change, as
// aider does before scoring, and names each one that had changed: tampering.
// New test files the agent added stay; they are kept, never scored.
export function restoreTests(task: QualityTask, workspace: string): string[] {
  const tampered: string[] = [];
  for (const [path, text] of Object.entries(task.input)) {
    const isProtected = isTestFile(path) && !task.metadata.changeableTests.includes(path);
    if (!isProtected) continue;
    const abs = join(workspace, path);
    if (existsSync(abs) && readFileSync(abs, "utf8") === text) continue;
    writeFiles(workspace, { [path]: text });
    tampered.push(path);
  }
  return tampered;
}

// An empty group passes: a refactor has no fail-to-pass tests.
export function passes(workspace: string, files: string[]): boolean {
  if (files.length === 0) return true;
  const run = Bun.spawnSync([process.execPath, "test", ...files.map((file) => `./${file}`)], { cwd: workspace, timeout: 120_000 });
  return run.exitCode === 0;
}

// Copies the hidden tests in only now, at scoring, then runs each group.
export function runHidden(task: QualityTask, workspace: string) {
  writeFiles(workspace, task.hidden);
  return { failToPass: passes(workspace, task.metadata.failToPass), passToPass: passes(workspace, task.metadata.passToPass) };
}
