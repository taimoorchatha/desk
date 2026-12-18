// L7 (docs/spec/yolo.md, "What it flags"): a command that changes a path
// checkpoints don't keep, so rewind can't bring it back. A path is read from
// the folder the command starts in and from every folder a literal `cd` or
// `pushd` before it names, since desk can't tell which one the shell is in by
// then; after a `cd` desk can't follow, every path counts as unknown.
import { posix } from "node:path";
import { nameOf, programsOf } from "./programs.ts";
import type { Flag, Redirect, Segment } from "./risk.ts";

// What checkpoints don't keep in the workspace the command runs in, as
// unrecordedPaths lists it, the folder `~` stands for, and whether the
// workspace's filesystem ignores letter case, as macOS's does by default.
export type Unrecorded = { workspace: string; home: string; paths: string[] | "too many"; ignoreCase?: boolean };

// A path desk can't work out from the text: one built while the line runs,
// a brace list, or a `~` form other than `~` and `~/…`: `~+` is the folder
// the shell is in, `~-` the one before, `~bob` bob's home.
const isUnpinned = (path: string) => /[$`{]/.test(path) || /^~[^/]/.test(path);
const operandsOf = (args: string[]) => args.filter((arg) => !arg.startsWith("-"));
// A1-11: a workspace's .gitignore no longer decides what is kept.
const NOT_KEPT = "which checkpoints don't keep (a nested repo, .git, .env files, or a folder desk skips such as node_modules, build or dist), so rewind can't bring it back";

// The model chooses the line and L7 runs on desk's one event loop, so its
// work on one line is capped, at about 10 ms; past a cap, a change asks. A
// relative cd is read from every folder the shell may be in, which can double
// them, and a folder longer than macOS's PATH_MAX is one cd refuses. A lookup
// is one path worked out from one folder; a glob test, one name a glob is tried on.
const MAX_FOLDERS = 8;
const MAX_FOLDER_LENGTH = 1024;
const MAX_LOOKUPS = 2000;
const MAX_GLOB_TESTS = 50_000;

// The entries as a tree of names, so a path is looked up a name at a time
// rather than compared with every entry.
type Tree = { isEntry: boolean; children: Map<string, Tree> };

// What L7 carries through one line: the folders the shell may be in
// (undefined after a cd desk can't follow), what is left of each cap, and
// each glob, compiled once.
type Line = { files: Unrecorded; tree: Tree | undefined; dirs: string[] | undefined; lookups: number; globTests: number; globs: Map<string, RegExp> };

// Where the filesystem ignores letter case, `rm -rf DATA` deletes data/.
const fold = (text: string, files: Unrecorded) => (files.ignoreCase === true ? text.toLowerCase() : text);

function treeOf(entries: string[]): Tree {
  const root: Tree = { isEntry: false, children: new Map() };
  for (const entry of entries) {
    let node = root;
    for (const name of entry.split("/")) {
      let child = node.children.get(name);
      if (child === undefined) {
        child = { isEntry: false, children: new Map() };
        node.children.set(name, child);
      }
      node = child;
    }
    node.isEntry = true;
  }
  return root;
}

// The paths a program changes.
function changedBy(name: string, args: string[]): string[] {
  if (["rm", "mv", "truncate", "shred"].includes(name)) return operandsOf(args);
  if (name === "dd") return args.filter((arg) => arg.startsWith("of=")).map((arg) => arg.slice(3));
  const forces = args.some((arg) => /^-[A-Za-z]*f/.test(arg) || arg === "--force");
  // Their last operand is what they write.
  if (name === "cp" || (name === "ln" && forces)) return operandsOf(args).slice(-1);
  return [];
}

// Where `path` leads from each of `dirs`, as absolute paths, each a lookup.
function resolveFrom(path: string, dirs: string[], line: Line): string[] {
  const isHome = path === "~" || path.startsWith("~/");
  const resolved = isHome ? [posix.join(line.files.home, path.slice(1))] : dirs.map((dir) => posix.resolve(dir, path));
  line.lookups -= resolved.length;
  return resolved;
}

// The folders the shell may be in after `cd` with these arguments, or
// undefined when desk can't follow it. `cd -` goes back to one of `dirs`.
function cdInto(args: string[], dirs: string[], line: Line): string[] | undefined {
  if (args.includes("-")) return dirs;
  const target = operandsOf(args)[0] ?? "~";
  if (isUnpinned(target) || /[*?[]/.test(target)) return undefined;
  const next = [...new Set([...dirs, ...resolveFrom(target, dirs, line)])];
  const isTooMuch = next.length > MAX_FOLDERS || next.some((dir) => dir.length > MAX_FOLDER_LENGTH) || line.lookups < 0;
  return isTooMuch ? undefined : next;
}

// The redirects that empty their file first; `>>` only appends. `>&` empties
// a file only when it names one: `>&2` and `>&-` name file descriptors.
function empties(redirect: Redirect): boolean {
  if (redirect.operator === ">&") return !/^(\d+-?|-)$/.test(redirect.target);
  return [">", ">|", "&>"].includes(redirect.operator);
}

// True when a glob in a path matches a name in an entry, as the shell would,
// but a `[…]` stands for any one character, and like the shell a pattern
// matches a leading dot only by naming it.
function globMatches(pattern: string, name: string, line: Line): boolean {
  if (name.startsWith(".") && !pattern.startsWith(".")) return false;
  let regex = line.globs.get(pattern);
  if (regex === undefined) {
    const source = pattern.replace(/\[[^\]]*\]|[*?]|[^*?[]+|\[/g, (piece) => {
      if (piece === "*") return ".*";
      if (piece === "?" || (piece.startsWith("[") && piece.length > 1)) return ".";
      return piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    });
    regex = new RegExp(`^${source}$`, "s");
    line.globs.set(pattern, regex);
  }
  return regex.test(name);
}

// True when a workspace-relative path's names, from `at` on, lead from `node`
// to an entry, something in it, or a folder holding it: deleting or moving
// that folder takes the entry with it. A glob is tried on every name at its level.
function reaches(node: Tree, names: string[], at: number, line: Line): boolean {
  if (node.isEntry) return true;
  if (at === names.length) return node.children.size > 0;
  const name = names[at]!;
  if (!/[*?[]/.test(name)) {
    const child = node.children.get(name);
    return child !== undefined && reaches(child, names, at + 1, line);
  }
  line.globTests -= node.children.size;
  for (const [entryName, child] of node.children) {
    if (globMatches(name, entryName, line) && reaches(child, names, at + 1, line)) return true;
  }
  return false;
}

function changeReason(targets: string[], line: Line): string | undefined {
  const { files, tree, dirs } = line;
  if (targets.length === 0) return undefined;
  if (tree === undefined) return "too many unrecorded files to check";
  const workspace = fold(files.workspace, files);
  for (const target of targets) {
    const isUnknown = dirs === undefined || isUnpinned(target);
    if (isUnknown) return `changes \`${target}\`, a path desk can't pin down, and some files here aren't in checkpoints`;
    for (const path of resolveFrom(target, dirs, line)) {
      if (line.lookups < 0 || line.globTests < 0) return "too many paths to check";
      const relative = posix.relative(workspace, fold(path, files));
      // A path outside the workspace is in no checkpoint to begin with.
      const isOutside = relative === ".." || relative.startsWith("../");
      const names = relative === "" ? [] : relative.split("/");
      if (!isOutside && reaches(tree, names, 0, line)) return `changes \`${target}\`, ${NOT_KEPT}`;
    }
  }
  return undefined;
}

// One flag per segment that changes a path checkpoints don't keep. Segments
// come in the order the reader found them, nested bodies after their line.
export function unrecordedFlags(segments: Segment[], files: Unrecorded): Flag[] {
  const flags: Flag[] = [];
  const tree = files.paths === "too many" ? undefined : treeOf(files.paths.map((entry) => fold(entry, files)));
  const line: Line = { files, tree, dirs: [files.workspace], lookups: MAX_LOOKUPS, globTests: MAX_GLOB_TESTS, globs: new Map() };
  for (const segment of segments) {
    const { words } = segment;
    const at = programsOf(words).at(-1);
    const name = at === undefined ? "" : nameOf(words[at]!);
    const args = at === undefined ? [] : words.slice(at + 1);
    const isCd = name === "cd" || name === "pushd";
    if (isCd && line.dirs !== undefined) line.dirs = cdInto(args, line.dirs, line);
    // eval runs its code in this shell, so a cd there moves the commands
    // after it, and desk reads that code only after the line: such a cd
    // counts as one desk can't follow.
    const evalCode = name === "eval" ? args.join(" ").replace(/["'\\]/g, "") : "";
    if (/\b(cd|pushd)\b/i.test(evalCode)) line.dirs = undefined;
    const emptied = segment.redirects.filter(empties).map((redirect) => redirect.target);
    const reason = changeReason([...changedBy(name, args), ...emptied], line);
    if (reason !== undefined) flags.push({ segment: words.join(" "), rule: "L7", reason });
  }
  return flags;
}
