// search: lines matching a regular expression in workspace files. It uses
// ripgrep when it is installed and a slower plain scan otherwise. Either way
// it never follows a symlink, and the model's values never reach rg as flags.
import { statSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { basename, matchesGlob, relative } from "node:path";
import { z } from "zod";
import { defaultPolicy, isSecretEnvName, sandboxedSpawn, threadTempDir } from "../sandbox/index.ts";
import type { ToolCtx, ToolDef } from "../types.ts";
import { walkFiles } from "./list_files.ts";
import { ENV_REFUSAL, OutsideWorkspaceError, insideWorkspace, linkedPolicy, shown } from "./paths.ts";
import { allowedEnv } from "./run-command.ts";

const MAX_MATCHES = 500;
const MAX_MATCHES_PER_FILE = 200;
const MAX_LINE_CHARS = 500;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;

const schema = z.object({
  pattern: z.string().min(1),
  path: z.string().min(1).optional(),
  glob: z.string().min(1).optional(),
});

type Input = z.infer<typeof schema>;
type Match = { file: string; line: number; text: string };
type RgMessage = { type: string; data: { path?: { text?: string }; line_number?: number; lines?: { text?: string } } };

// Reads rg's JSON lines as they arrive and kills it once there are more
// matches than we will show, so a huge result never sits in memory. rg runs
// in the sandbox with network off, like any command.
async function runRg(input: Input, root: string, ctx: ToolCtx) {
  const glob = input.glob;
  // Last, so it beats the model's glob. Bwrap hides only the top folder's .env
  // files, so this keeps deeper ones out on Linux. The templates go too: rg
  // can't exclude by exception, and read_file still reads them.
  const envExclude = ctx.readEnvFiles ? [] : ["--iglob=!.env*"];
  const args = ["rg", "--json", "--no-config", "--max-count=200", "-e", input.pattern, ...(glob ? ["--glob=" + glob] : []), ...envExclude, "--", root];
  const policy = defaultPolicy(ctx.workspace, threadTempDir(ctx.thread), false, ctx.readEnvFiles);
  // insideWorkspace checked the folder; a swap since then shows up here (see run_command).
  const moved = linkedPolicy(ctx.workspace, policy.workspace);
  if (moved) throw new OutsideWorkspaceError(moved);
  // The allow-list also keeps out RIPGREP_CONFIG_PATH (--no-config covers that too).
  const proc = sandboxedSpawn(args, policy, { cwd: ctx.workspace, env: allowedEnv(), signal: ctx.signal });
  const closed = new Promise<number | null>((resolve, reject) => {
    proc.once("close", resolve);
    proc.once("error", reject);
  });
  let stderr = "";
  proc.stderr!.on("data", (chunk) => (stderr += chunk));

  const matches: Match[] = [];
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of proc.stdout!) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const message = JSON.parse(line) as RgMessage;
      if (message.type !== "match") continue;
      const data = message.data;
      matches.push({ file: data.path?.text ?? "(a path that is not UTF-8)", line: data.line_number ?? 0, text: data.lines?.text ?? "" });
    }
    if (matches.length > MAX_MATCHES) {
      proc.kill();
      break;
    }
  }
  const exitCode = await closed;
  ctx.signal.throwIfAborted();
  return { matches, exitCode, stderr };
}

// The fallback when rg is missing. walkFiles already leaves out symlinks and
// special files; the lstat here catches a file swapped for one since the walk.
export async function scanFiles(input: Input, root: string, signal: AbortSignal, readEnvFiles = false): Promise<Match[]> {
  const regex = new RegExp(input.pattern);
  const files = statSync(root).isDirectory() ? await walkFiles(root, signal, readEnvFiles) : [root];
  const matches: Match[] = [];
  for (const file of files) {
    // Like rg, a glob without a slash matches the file name in any folder.
    const globTarget = input.glob?.includes("/") ? relative(root, file) : basename(file);
    if (input.glob && !matchesGlob(globTarget, input.glob)) continue;
    signal.throwIfAborted();
    const stats = await lstat(file);
    if (!stats.isFile() || stats.size > MAX_SCAN_BYTES) continue;
    const text = await readFile(file, "utf8");
    if (text.includes("\0")) continue;

    const lines = text.split("\n");
    let inThisFile = 0;
    for (let i = 0; i < lines.length && inThisFile < MAX_MATCHES_PER_FILE; i++) {
      if (!regex.test(lines[i]!)) continue;
      matches.push({ file, line: i + 1, text: lines[i]! });
      inThisFile++;
      if (matches.length > MAX_MATCHES) return matches;
    }
  }
  return matches;
}

function formatMatches(matches: Match[], input: Input, workspace: string): string {
  if (matches.length === 0) return `No matches for ${input.pattern}.`;
  const lines = matches.slice(0, MAX_MATCHES).map((match) => {
    const text = match.text.trimEnd();
    const clipped = text.length > MAX_LINE_CHARS ? text.slice(0, MAX_LINE_CHARS) + " ..." : text;
    return `${shown(workspace, match.file)}:${match.line}: ${clipped}`;
  });
  if (matches.length > MAX_MATCHES) lines.push(`(stopped at ${MAX_MATCHES} matches; narrow the pattern, path or glob)`);
  return lines.join("\n");
}

export const searchTool: ToolDef<Input> = {
  name: "search",
  description:
    "Search file contents with a regular expression (ripgrep syntax). Returns path:line: text for each match. Use glob to limit the files, e.g. \"*.ts\" or \"src/**/*.py\". Skips hidden and git-ignored files when ripgrep is installed.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Regular expression to look for." },
      path: { type: "string", description: "Folder or file to search, relative to the workspace. Default: the workspace." },
      glob: { type: "string", description: 'Only search files matching this glob, e.g. "*.ts".' },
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
  title: (input) => `search ${input.pattern}`,

  async run(input, ctx) {
    const root = insideWorkspace(ctx.workspace, input.path ?? ".", "read", ctx.readEnvFiles);
    // A glob that names .env files gets the reason, not an empty result. Only
    // one that names them: "*" or "!test/**" must still search everything
    // else, and rg's --iglob=!.env* (or the scan) keeps the .env files out.
    const glob = input.glob ?? "";
    const lastSegment = glob.split("/").at(-1) ?? "";
    const namesEnv = !glob.startsWith("!") && isSecretEnvName(lastSegment);
    if (namesEnv && !ctx.readEnvFiles) return { output: `${input.glob} matches .env files: ${ENV_REFUSAL}`, isError: true };
    // rg opens a path it is given even if it is a FIFO, and then blocks until
    // something writes to it, which may be never.
    const stats = statSync(root);
    const searchable = stats.isDirectory() || stats.isFile();
    if (!searchable) return { output: `${input.path} is not a file or folder, so it can't be searched.`, isError: true };
    if (!Bun.which("rg")) return { output: formatMatches(await scanFiles(input, root, ctx.signal, ctx.readEnvFiles), input, ctx.workspace) };

    const rg = await runRg(input, root, ctx);
    // rg exits 2 on any error, even one unreadable file among good matches.
    const failed = rg.exitCode === 2 && rg.matches.length === 0;
    if (failed) return { output: `search failed: ${rg.stderr.trim()}`, isError: true };
    return { output: formatMatches(rg.matches, input, ctx.workspace) };
  },
};
