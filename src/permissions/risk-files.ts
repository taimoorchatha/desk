// L7 (docs/spec/yolo.md, "What it flags"): a command that changes a path
// checkpoints don't keep, so rewind can't bring it back. A path is read from
// the folder the command starts in and from every folder a literal `cd` or
// `pushd` before it names, since desk can't tell which one the shell is in by
// then; after a `cd` desk can't follow, every path counts as unknown.
import { posix } from "node:path";
import { nameOf, programsOf } from "./programs.ts";
import type { Flag, Segment } from "./risk.ts";

// What checkpoints don't keep in the workspace the command runs in, as
// unrecordedPaths lists it, the folder `~` stands for, and whether the
// workspace's filesystem ignores letter case, as macOS's does by default.
export type Unrecorded = { workspace: string; home: string; paths: string[] | "too many"; ignoreCase?: boolean };

const isBuilt = (text: string) => /[$`]/.test(text);
const operandsOf = (args: string[]) => args.filter((arg) => !arg.startsWith("-"));
// The redirects that empty their file first; `>>` only appends.
const TRUNCATES = [">", ">|", "&>"];
const NOT_KEPT = "which checkpoints don't keep (git-ignored, a nested repo, or .git), so rewind can't bring it back";

// The paths a program changes.
function changedBy(name: string, args: string[]): string[] {
  if (["rm", "mv", "truncate", "shred"].includes(name)) return operandsOf(args);
  if (name === "dd") return args.filter((arg) => arg.startsWith("of=")).map((arg) => arg.slice(3));
  const forces = args.some((arg) => /^-[A-Za-z]*f/.test(arg) || arg === "--force");
  // Their last operand is what they write.
  if (name === "cp" || (name === "ln" && forces)) return operandsOf(args).slice(-1);
  return [];
}

// Where `path` leads from each of `dirs`, as absolute paths.
function resolveFrom(path: string, dirs: string[], home: string): string[] {
  const isHome = path === "~" || path.startsWith("~/");
  return isHome ? [posix.join(home, path.slice(1))] : dirs.map((dir) => posix.resolve(dir, path));
}

// The folders the shell may be in after `cd` with these arguments, or
// undefined when desk can't follow it. `cd -` goes back to one of `dirs`.
function cdInto(args: string[], dirs: string[], home: string): string[] | undefined {
  if (args.includes("-")) return dirs;
  const target = operandsOf(args)[0] ?? "~";
  if (isBuilt(target) || /[*?[{]/.test(target)) return undefined;
  return [...new Set([...dirs, ...resolveFrom(target, dirs, home)])];
}

// True when a name in a path matches one in an entry. A glob is matched as
// the shell would, but a `[…]` stands for any one character, and like the
// shell a pattern matches a leading dot only by naming it.
function namesMatch(pattern: string, name: string): boolean {
  if (!/[*?[]/.test(pattern)) return pattern === name;
  if (name.startsWith(".") && !pattern.startsWith(".")) return false;
  const source = pattern.replace(/\[[^\]]*\]|[*?]|[^*?[]+|\[/g, (piece) => {
    if (piece === "*") return ".*";
    if (piece === "?" || (piece.startsWith("[") && piece.length > 1)) return ".";
    return piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  });
  return new RegExp(`^${source}$`, "s").test(name);
}

// True when a workspace-relative path names an entry, something in it, or a
// folder holding it: deleting or moving that folder takes the entry with it.
function overlaps(path: string, entry: string): boolean {
  if (path === "") return true;
  const names = path.split("/");
  const entryNames = entry.split("/");
  const shared = Math.min(names.length, entryNames.length);
  for (let at = 0; at < shared; at++) {
    if (!namesMatch(names[at]!, entryNames[at]!)) return false;
  }
  return true;
}

function changeReason(targets: string[], dirs: string[] | undefined, files: Unrecorded): string | undefined {
  const entries = files.paths;
  if (targets.length === 0) return undefined;
  if (entries === "too many") return "too many unrecorded files to check";
  // There `rm -rf DATA` deletes data/.
  const fold = (text: string) => (files.ignoreCase === true ? text.toLowerCase() : text);
  for (const target of targets) {
    const isUnknown = dirs === undefined || isBuilt(target) || target.includes("{");
    if (isUnknown) return `changes \`${target}\`, a path desk can't pin down, and some files here aren't in checkpoints`;
    const relative = resolveFrom(target, dirs, files.home).map((path) => posix.relative(fold(files.workspace), fold(path)));
    // A path outside the workspace is in no checkpoint to begin with.
    const inside = relative.filter((path) => path !== ".." && !path.startsWith("../"));
    const isUnrecorded = inside.some((path) => entries.some((entry) => overlaps(path, fold(entry))));
    if (isUnrecorded) return `changes \`${target}\`, ${NOT_KEPT}`;
  }
  return undefined;
}

// One flag per segment that changes a path checkpoints don't keep. Segments
// come in the order the reader found them, nested bodies after their line.
export function unrecordedFlags(segments: Segment[], files: Unrecorded): Flag[] {
  const flags: Flag[] = [];
  let dirs: string[] | undefined = [files.workspace];
  for (const segment of segments) {
    const { words } = segment;
    const at = programsOf(words).at(-1);
    const name = at === undefined ? "" : nameOf(words[at]!);
    const args = at === undefined ? [] : words.slice(at + 1);
    const isCd = name === "cd" || name === "pushd";
    if (isCd && dirs !== undefined) dirs = cdInto(args, dirs, files.home);
    const emptied = segment.redirects.filter((redirect) => TRUNCATES.includes(redirect.operator)).map((redirect) => redirect.target);
    const reason = changeReason([...changedBy(name, args), ...emptied], dirs, files);
    if (reason !== undefined) flags.push({ segment: words.join(" "), rule: "L7", reason });
  }
  return flags;
}
