// list_files: files in the workspace whose path matches a glob, newest first.
// The walk is by hand so it never enters or follows a symlink: a link to a
// folder outside the workspace must not leak what is there.
import { realpathSync, statSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, matchesGlob, relative } from "node:path";
import { z } from "zod";
import type { ToolDef } from "../types.ts";
import { hiddenPaths, isSecretFile, isSecretFolder } from "../sandbox/index.ts";
import { OutsideWorkspaceError, insideWorkspace, isInside, shownPaths } from "./paths.ts";

const MAX_RESULTS = 500;
const SKIPPED_FOLDERS = new Set([".git", "node_modules", "dist", "build", ".venv"]);
const GLOB_SLICE = 2048;
const LSTAT_BATCH = 256;

function swappedForLink(folder: string, realNow: string): OutsideWorkspaceError {
  return new OutsideWorkspaceError(`A folder on ${folder} was swapped for a link during the listing (it now leads to ${realNow}); desk won't follow it.`);
}

// Absolute paths of the regular files under root. Symlinks, FIFOs and other
// special files are left out, and so are hidden paths and folders the process
// can't read.
// root must be its own real path, as insideWorkspace returned it. A command
// left running can swap it for a link after that check, and the walk would
// then list wherever the link leads. Refused here, once, for both callers:
// every path the walk builds starts with root.
// Starting at a real path and never following a symlink, every path the walk
// builds is real, so hidden paths are matched by prefix: a realpath per entry
// was most of the walk's time. A folder on that path can still be swapped for
// a link mid-walk, so after each readdir the folder must still be its own real
// path. A swap undone before that check still slips through.
// The readdir is async so a Stop, which arrives as an HTTP request, can run
// between folders and be seen by the signal check. Secret files and folders
// (src/sandbox/secret-files.ts) are left out unless the owner's readEnvFiles
// switch is on (see insideWorkspace).
export async function walkFiles(root: string, signal: AbortSignal, readEnvFiles = false): Promise<string[]> {
  const start = realpathSync(root);
  if (start !== root) throw swappedForLink(root, start);
  const files: string[] = [];
  const folders = [start];
  const hidden = hiddenPaths();
  while (folders.length > 0) {
    signal.throwIfAborted();
    const folder = folders.pop()!;
    let entries;
    let realNow;
    try {
      entries = await readdir(folder, { withFileTypes: true });
      realNow = realpathSync(folder);
    } catch {
      continue;
    }
    if (realNow !== folder) throw swappedForLink(folder, realNow);
    for (const entry of entries) {
      const path = join(folder, entry.name);
      const isHiddenPath = hidden.some((hiddenPath) => isInside(hiddenPath, path));
      const isSecret = (entry.isFile() && isSecretFile(path)) || (entry.isDirectory() && isSecretFolder(path));
      const isHiddenSecret = !readEnvFiles && isSecret;
      if (isHiddenPath || isHiddenSecret) continue;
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
    const root = insideWorkspace(ctx.workspace, input.path ?? ".", "read", ctx.readEnvFiles);
    if (!statSync(root).isDirectory()) return { output: `${input.path} is not a folder.`, isError: true };
    const files = await walkFiles(root, ctx.signal, ctx.readEnvFiles);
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
