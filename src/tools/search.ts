// search: lines matching a regular expression in workspace files. It uses
// ripgrep when it is installed and a slower plain scan otherwise. Either way
// it never follows a symlink, and the model's values never reach rg as flags.
import { statSync } from "node:fs";
import { basename, matchesGlob, relative } from "node:path";
import { z } from "zod";
import { bwrapTooOldAtStart } from "../sandbox/bwrap-version.ts";
import { defaultPolicy, isSecretEnvName, isSecretFile, sandboxedSpawn, threadTempDir } from "../sandbox/index.ts";
import { SECRET_RG_EXCLUDES } from "../sandbox/secret-files.ts";
import type { ToolCtx, ToolDef } from "../types.ts";
import { walkFiles } from "./list_files.ts";
import { OutsideWorkspaceError, SECRET_REFUSAL, insideWorkspace, linkedPolicy, readCheckedFile, shownPaths } from "./paths.ts";
import { allowedEnv } from "./run-command.ts";

// Collected before the search stops. Enough that a typical search is complete,
// so its sorted output is the same on every run.
const MAX_MATCHES = 5_000;
const MAX_MATCHES_PER_FILE = 200;
const SHOWN_PER_FILE = 20;
const MAX_LINE_CHARS = 500;
// Whole files only, and under the registry's OUTPUT_CAP, so the result is
// never cut in the middle of a line.
const OUTPUT_BUDGET = 20_000;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;
// rg ignores --max-columns with --json, so one line can be a whole minified
// file, or carry thousands of submatches. A JSON line past this is dropped as
// it streams, so its size can't stall the event loop or fill memory.
const MAX_JSON_LINE = 1_000_000;

const schema = z.object({
  pattern: z.string().min(1),
  path: z.string().min(1).optional(),
  glob: z.string().min(1).optional(),
  context: z.number().int().min(0).max(3).optional(),
  files_only: z.boolean().optional(),
  ignore_case: z.boolean().optional(),
});

type Input = z.infer<typeof schema>;
// context marks a line shown around a match, not a match itself.
type Match = { file: string; line: number; text: string; context?: boolean };
type RgMessage = { type: string; data: { path?: { text?: string }; line_number?: number; lines?: { text?: string } } };

// Reads rg's JSON lines as they arrive and kills it past MAX_MATCHES, so a
// huge result never sits in memory. rg runs in the sandbox with network off,
// like any command.
async function runRg(input: Input, root: string, ctx: ToolCtx, plainText: boolean) {
  const glob = input.glob;
  // Last, so they beat the model's glob. Bwrap hides only the top folder's
  // secret files, so these keep deeper ones out on Linux.
  const secretExcludes = ctx.readEnvFiles ? [] : SECRET_RG_EXCLUDES;
  const args = ["rg", "--json", "--no-config", `--max-count=${MAX_MATCHES_PER_FILE}`, ...(plainText ? ["--fixed-strings"] : [])];
  // Only validated values become flags: a number from 0 to 3 and two booleans.
  const context = input.files_only ? 0 : (input.context ?? 0);
  if (context > 0) args.push(`--context=${context}`);
  if (input.ignore_case) args.push("--ignore-case");
  args.push("-e", input.pattern, ...(glob ? ["--glob=" + glob] : []), ...secretExcludes, "--", root);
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
  let hits = 0;
  let hugeMatches = 0;
  const decoder = new TextDecoder();
  let pending = "";
  // Set while the rest of a line past MAX_JSON_LINE streams in.
  let dropping = false;
  for await (const chunk of proc.stdout!) {
    // Only the new text is searched for line ends, so the time spent on a
    // long line grows with its length, not with its length squared.
    const decoded = decoder.decode(chunk, { stream: true });
    let start = 0;
    let end = decoded.indexOf("\n");
    while (end !== -1) {
      const line = pending + decoded.slice(start, end);
      const wasDropped = dropping;
      pending = "";
      dropping = false;
      start = end + 1;
      end = decoded.indexOf("\n", start);
      if (wasDropped) continue;
      const message = JSON.parse(line) as RgMessage;
      const isContext = message.type === "context";
      if (message.type !== "match" && !isContext) continue;
      if (!isContext) hits++;
      const data = message.data;
      const text = clipLine(data.lines?.text ?? "");
      matches.push({ file: data.path?.text ?? "(a path that is not UTF-8)", line: data.line_number ?? 0, text, context: isContext });
    }
    pending += decoded.slice(start);
    const isHuge = pending.length > MAX_JSON_LINE;
    const isHugeMatch = isHuge && !dropping && pending.startsWith('{"type":"match"');
    if (isHugeMatch) hugeMatches++;
    if (isHuge) {
      dropping = true;
      pending = "";
    }
    if (hits > MAX_MATCHES) {
      proc.kill();
      break;
    }
  }
  // rg prints each file's matches together, so if it was stopped, only the
  // file it was printing last may be missing some.
  const cutFile = hits > MAX_MATCHES ? matches.at(-1)?.file : undefined;
  const exitCode = await closed;
  ctx.signal.throwIfAborted();
  return { matches, exitCode, stderr, cutFile, hugeMatches };
}

const nextTurn = () => new Promise((resume) => setImmediate(resume));

// The fallback when rg is missing. It reads in desk's own process, outside the
// sandbox, and a command left running can swap a folder for a link at any
// moment after insideWorkspace checked root. So the walk refuses a root that
// is no longer its own real path, and every file is opened following no link
// (readCheckedFile), which also takes its type and size from the open file:
// the walk's answer may be stale by then.
export async function scanFiles(input: Input, root: string, signal: AbortSignal, readEnvFiles = false, plainText = false): Promise<Match[]> {
  const regex = new RegExp(plainText ? RegExp.escape(input.pattern) : input.pattern, input.ignore_case ? "i" : "");
  const context = input.files_only ? 0 : (input.context ?? 0);
  const files = statSync(root).isDirectory() ? await walkFiles(root, signal, readEnvFiles) : [root];
  const matches: Match[] = [];
  let hits = 0;
  for (const file of files) {
    // Like rg, a glob without a slash matches the file name in any folder.
    const globTarget = input.glob?.includes("/") ? relative(root, file) : basename(file);
    if (input.glob && !matchesGlob(globTarget, input.glob)) continue;
    // The read is synchronous, so other chats and a Stop get a turn per file.
    await nextTurn();
    signal.throwIfAborted();
    const bytes = readCheckedFile(file, MAX_SCAN_BYTES);
    if (!bytes) continue;
    const text = bytes.toString("utf8");
    if (text.includes("\0")) continue;

    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    const hitLines: number[] = [];
    for (let i = 0; i < lines.length && hitLines.length < MAX_MATCHES_PER_FILE; i++) {
      if (regex.test(lines[i]!)) hitLines.push(i);
    }
    // The lines to show: each hit and its context, each line once, in order.
    const shownLines = new Set<number>();
    for (const hit of hitLines) {
      const last = Math.min(lines.length - 1, hit + context);
      for (let i = Math.max(0, hit - context); i <= last; i++) shownLines.add(i);
    }
    const isHit = new Set(hitLines);
    for (const i of [...shownLines].sort((a, b) => a - b)) {
      matches.push({ file, line: i + 1, text: clipLine(lines[i]!), context: !isHit.has(i) });
    }
    hits += hitLines.length;
    if (hits > MAX_MATCHES) return matches;
  }
  return matches;
}

function clipLine(text: string): string {
  const line = text.trimEnd();
  return line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS) + " ..." : line;
}

// One group per file, files sorted by path and lines by number, so the same
// matches always print the same way, whatever order rg found them in.
function groupByFile(matches: Match[]): Match[][] {
  const sorted = matches.toSorted((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  const groups: Match[][] = [];
  for (const match of sorted) {
    const last = groups.at(-1);
    if (last && last[0]!.file === match.file) last.push(match);
    else groups.push([match]);
  }
  return groups;
}

function countHits(entries: Match[]): number {
  return entries.filter((entry) => !entry.context).length;
}

// Matches print as path:line: text and context lines as path-line- text, as
// rg does. A file shows its first 20 matches, with their context, in whole
// lines that fit in budget. A file cut off when the search stopped, or at the
// per-file cap, may hold more matches than were counted.
function formatGroup(group: Match[], name: string, filesOnly: boolean, wasCut: boolean, budget = Infinity): string {
  const hits = countHits(group);
  const countIsFloor = wasCut || hits >= MAX_MATCHES_PER_FILE;
  if (filesOnly) return `${name}: ${hits}${countIsFloor ? " or more" : ""} ${hits === 1 ? "match" : "matches"}`;

  const lines: string[] = [];
  let shownHits = 0;
  let used = 0;
  for (const entry of group) {
    if (!entry.context && shownHits === SHOWN_PER_FILE) break;
    const mark = entry.context ? "-" : ":";
    const line = `${name}${mark}${entry.line}${mark} ${entry.text}`;
    if (used + line.length > budget) break;
    if (!entry.context) shownHits++;
    lines.push(line);
    used += line.length + 1;
  }
  const more = hits - shownHits;
  if (more <= 0) return lines.join("\n");
  lines.push(countIsFloor ? `(+${more} or more in this file)` : `(+${more} more in this file)`);
  return lines.join("\n");
}

function formatMatches({ matches, cutFile, hugeMatches = 0 }: Found, input: Input, workspace: string): string {
  if (matches.length === 0 && hugeMatches === 0) return `No matches for ${input.pattern}.`;
  const groups = groupByFile(matches);
  const names = shownPaths(workspace, groups.map((group) => group[0]!.file));
  const filesOnly = input.files_only ?? false;
  const parts: string[] = [];
  let used = 0;
  for (let i = 0; i < groups.length; i++) {
    const wasCut = groups[i]![0]!.file === cutFile;
    const text = formatGroup(groups[i]!, names[i]!, filesOnly, wasCut);
    const fits = used + text.length <= OUTPUT_BUDGET;
    // A first file too big for the budget shows what fits of it, because
    // narrowing the search to that one file would otherwise show nothing.
    if (!fits && i === 0) parts.push(formatGroup(groups[0]!, names[0]!, filesOnly, wasCut, OUTPUT_BUDGET));
    if (!fits) break;
    parts.push(text);
    used += text.length + 1;
  }

  const hidden = groups.slice(parts.length);
  const hiddenMatches = hidden.reduce((sum, group) => sum + countHits(group), 0);
  const notes: string[] = [];
  if (hidden.length > 0) notes.push(`${hiddenMatches} more matches in ${hidden.length} files`);
  if (countHits(matches) > MAX_MATCHES) notes.push(`the search stopped after ${MAX_MATCHES} matches`);
  if (notes.length > 0) parts.push(`(${notes.join("; ")}; narrow the pattern, path or glob)`);
  if (hugeMatches > 0) parts.push(`(${hugeMatches} matching lines are over 1 MB, so they aren't shown)`);
  return parts.join("\n");
}

// cutFile: the file rg was printing when it was stopped. hugeMatches: matches
// on lines too long to show.
type Found = { matches: Match[]; cutFile?: string; hugeMatches?: number; error?: string; badRegex?: boolean };

async function findMatches(input: Input, root: string, ctx: ToolCtx, plainText: boolean): Promise<Found> {
  if (!Bun.which("rg")) {
    try {
      return { matches: await scanFiles(input, root, ctx.signal, ctx.readEnvFiles, plainText) };
    } catch (error) {
      if (error instanceof SyntaxError) return { matches: [], error: error.message, badRegex: true };
      throw error;
    }
  }
  // bwrap's refusal exits 1, which rg means as "no matches", so the model was
  // told the text isn't in the workspace (issue #99). The sandbox is named instead.
  const tooOld = bwrapTooOldAtStart();
  if (tooOld) return { matches: [], error: `The sandbox can't start, so the search didn't run: ${tooOld.detail}. The owner can fix it: ${tooOld.fix}` };
  const rg = await runRg(input, root, ctx, plainText);
  // rg exits 2 on any error, even one unreadable file among good matches.
  const failed = rg.exitCode === 2 && rg.matches.length === 0;
  if (!failed) return { matches: rg.matches, cutFile: rg.cutFile, hugeMatches: rg.hugeMatches };
  return { matches: [], error: rg.stderr.trim(), badRegex: rg.stderr.includes("regex parse error") };
}

export const searchTool: ToolDef<Input> = {
  name: "search",
  description:
    "Search file contents with a regular expression (ripgrep syntax). Returns path:line: text for each match, sorted and grouped by file, at most 20 per file; context lines show as path-line- text. An invalid regex is searched as plain text. Use glob to limit the files, e.g. \"*.ts\" or \"src/**/*.py\". Skips hidden and git-ignored files when ripgrep is installed.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Regular expression to look for." },
      path: { type: "string", description: "Folder or file to search, relative to the workspace. Default: the workspace." },
      glob: { type: "string", description: 'Only search files matching this glob, e.g. "*.ts".' },
      context: { type: "integer", minimum: 0, maximum: 3, description: "Lines to show before and after each match. Default: 0." },
      files_only: { type: "boolean", description: "List only the matching files, with their match counts." },
      ignore_case: { type: "boolean", description: "Match upper and lower case alike." },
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
    // A glob that names secret files (*.pem, .env*) gets the reason, not an
    // empty result. Only one that names them: "*" or "!test/**" must still
    // search everything else, and rg's excludes (or the scan) keep them out.
    const glob = input.glob ?? "";
    const lastSegment = glob.split("/").at(-1) ?? "";
    const namesSecret = !glob.startsWith("!") && isSecretFile(lastSegment);
    const what = isSecretEnvName(lastSegment) ? ".env files" : "key or credentials files";
    if (namesSecret && !ctx.readEnvFiles) return { output: `${input.glob} matches ${what}: ${SECRET_REFUSAL}`, isError: true };
    // rg opens a path it is given even if it is a FIFO, and then blocks until
    // something writes to it, which may be never.
    const stats = statSync(root);
    const searchable = stats.isDirectory() || stats.isFile();
    if (!searchable) return { output: `${input.path} is not a file or folder, so it can't be searched.`, isError: true };

    const found = await findMatches(input, root, ctx, false);
    if (!found.error) return { output: formatMatches(found, input, ctx.workspace) };
    if (!found.badRegex) return { output: `search failed: ${found.error}`, isError: true };

    // A pattern like "foo(" is almost always meant literally, so searching it
    // as text saves the turn a regex error would cost.
    const plain = await findMatches(input, root, ctx, true);
    if (plain.error) return { output: `search failed: ${plain.error}`, isError: true };
    const note = `${JSON.stringify(input.pattern)} isn't valid regex, so it was searched as plain text.`;
    return { output: note + "\n" + formatMatches(plain, input, ctx.workspace) };
  },
};
