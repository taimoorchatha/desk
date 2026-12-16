// list_files: files in the workspace whose path matches a glob, newest first.
// The walk is by hand so it never enters or follows a symlink: a link to a
// folder outside the workspace must not leak what is there.
import { realpathSync, statSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, matchesGlob, relative } from "node:path";
import { z } from "zod";
import type { ToolDef } from "../types.ts";
import { hiddenPaths } from "../sandbox/index.ts";
import { insideWorkspace, isInside, shownPaths } from "./paths.ts";

const MAX_RESULTS = 500;
const SKIPPED_FOLDERS = new Set([".git", "node_modules", "dist", "build", ".venv"]);
const GLOB_SLICE = 2048;
const LSTAT_BATCH = 256;

// Absolute paths of the regular files under root's real path. Symlinks, FIFOs
// and other special files are left out, and so are hidden paths and folders
// the process can't read.
// Starting at the real path and never following a symlink, every path the walk
// builds is already real, so hidden paths are matched by prefix: a realpath
// per entry was most of the walk's time.
// The readdir is async so a Stop, which arrives as an HTTP request, can run
// between folders and be seen by the signal check.
export async function walkFiles(root: string, signal: AbortSignal): Promise<string[]> {
  const files: string[] = [];
  const folders = [realpathSync(root)];
  const hidden = hiddenPaths();
  while (folders.length > 0) {
    signal.throwIfAborted();
    const folder = folders.pop()!;
    let entries;
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(folder, entry.name);
      const isHiddenPath = hidden.some((hiddenPath) => isInside(hiddenPath, path));
      if (isHiddenPath) continue;
      if (entry.isFile()) files.push(path);
      const isWalkedFolder = entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name);
      if (isWalkedFolder) folders.push(path);
    }
  }
  return files;
}

// A 50k-file listing held the event loop for over 300 ms in one turn, so the
// glob runs in slices and lstat in batches, with a turn between each, where
// other chats run and a Stop is seen.
const nextTurn = () => new Promise((resume) => setImmediate(resume));

async function matching(files: string[], root: string, pattern: string, signal: AbortSignal): Promise<string[]> {
  const matches: string[] = [];
  for (let start = 0; start < files.length; start += GLOB_SLICE) {
    await nextTurn();
    signal.throwIfAborted();
    for (const file of files.slice(start, start + GLOB_SLICE)) {
      if (matchesGlob(relative(root, file), pattern)) matches.push(file);
    }
  }
  return matches;
}

async function newestFirst(files: string[], signal: AbortSignal): Promise<string[]> {
  const stamped: { file: string; mtime: number }[] = [];
  for (let start = 0; start < files.length; start += LSTAT_BATCH) {
    signal.throwIfAborted();
    const batch = files.slice(start, start + LSTAT_BATCH);
    const stats = await Promise.all(batch.map((file) => lstat(file)));
    batch.forEach((file, i) => stamped.push({ file, mtime: stats[i]!.mtimeMs }));
  }
  stamped.sort((a, b) => b.mtime - a.mtime);
  return stamped.slice(0, MAX_RESULTS).map(({ file }) => file);
}

const schema = z.object({
  pattern: z.string().min(1),
  path: z.string().min(1).optional(),
});

type Input = z.infer<typeof schema>;

export const listFilesTool: ToolDef<Input> = {
  name: "list_files",
  description:
    'Find files by name with a glob, newest first. The glob matches the path relative to `path` (default: the workspace), so use "**/*.ts" for every TypeScript file and "*.ts" only for the top folder. Skips .git, node_modules, dist, build and .venv.',
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: 'Glob such as "**/*.ts" or "src/**/test_*.py".' },
      path: { type: "string", description: "Folder to search in, relative to the workspace. Default: the workspace." },
    },
    required: ["pattern"],
  },
  parse(input) {
    const result = schema.safeParse(input);
    if (!result.success) throw new Error(z.prettifyError(result.error));
    return result.data;
  },
  kind: "search",
  parallel: true,
  title: (input) => (input.path ? `list ${input.pattern} in ${input.path}` : `list ${input.pattern}`),

  async run(input, ctx) {
    const root = insideWorkspace(ctx.workspace, input.path ?? ".");
    if (!statSync(root).isDirectory()) return { output: `${input.path} is not a folder.`, isError: true };
    const files = await walkFiles(root, ctx.signal);
    const matches = await matching(files, root, input.pattern, ctx.signal);
    if (matches.length === 0) return { output: `No files match ${input.pattern}.` };

    const shownNewest = shownPaths(ctx.workspace, await newestFirst(matches, ctx.signal));
    const lines = [...shownNewest];
    if (matches.length > MAX_RESULTS) {
      lines.push(`(showing the newest ${MAX_RESULTS} of ${matches.length} files; narrow the pattern or the path)`);
    }
    return { output: lines.join("\n"), display: { type: "files", paths: shownNewest } };
  },
};
