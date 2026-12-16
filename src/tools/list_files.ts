// list_files: files in the workspace whose path matches a glob, newest first.
// The walk is by hand so it never enters or follows a symlink: a link to a
// folder outside the workspace must not leak what is there.
import { lstatSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, matchesGlob, relative } from "node:path";
import { z } from "zod";
import type { ToolDef } from "../types.ts";
import { hiddenPaths, isHidden } from "../sandbox/index.ts";
import { insideWorkspace, shown } from "./paths.ts";

const MAX_RESULTS = 500;
const SKIPPED_FOLDERS = new Set([".git", "node_modules", "dist", "build", ".venv"]);

// Absolute paths of the regular files under root. Symlinks, FIFOs and other
// special files are left out, and so are hidden paths and folders the process
// can't read.
// The readdir is async so a Stop, which arrives as an HTTP request, can run
// between folders and be seen by the signal check.
export async function walkFiles(root: string, signal: AbortSignal): Promise<string[]> {
  const files: string[] = [];
  const folders = [root];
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
      if (isHidden(path, hidden)) continue;
      if (entry.isFile()) files.push(path);
      const isWalkedFolder = entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name);
      if (isWalkedFolder) folders.push(path);
    }
  }
  return files;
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
    const matches = files.filter((file) => matchesGlob(relative(root, file), input.pattern));
    if (matches.length === 0) return { output: `No files match ${input.pattern}.` };

    const newestFirst = matches
      .map((file) => ({ file, mtime: lstatSync(file).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, MAX_RESULTS)
      .map(({ file }) => shown(ctx.workspace, file));

    const lines = [...newestFirst];
    if (matches.length > MAX_RESULTS) {
      lines.push(`(showing the newest ${MAX_RESULTS} of ${matches.length} files; narrow the pattern or the path)`);
    }
    return { output: lines.join("\n"), display: { type: "files", paths: newestFirst } };
  },
};
