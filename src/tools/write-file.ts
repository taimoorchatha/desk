// write_file: create a file or replace one the model has already seen. The
// stale check and the diff are shared with edit_file, so both refuse the same way.
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { isSecretFile } from "../sandbox/index.ts";
import type { Seen, ToolDef, ToolDisplay } from "../types.ts";
import { OutsideWorkspaceError, fileHash, insideWorkspace, readChecked, shown, writeChecked } from "./paths.ts";

const DIFF_LIMIT_BYTES = 200 * 1024;
const DIFF_CONTEXT_LINES = 3;
// Text kept per file and per thread, in characters. Past the total, the
// oldest texts go first, and those files fall back to "read it first".
const KEEP_TEXT_CHARS = 256 * 1024;
const KEEP_TOTAL_CHARS = 16 * 1024 * 1024;
const MAX_CHANGED_LINES = 60;
const MAX_CHANGE_CHARS = 20_000;

// Records what the model now knows of `abs`. Re-inserting keeps the map in
// order of use, oldest first, so eviction drops the stalest text.
export function remember(seen: Map<string, Seen>, abs: string, hash: string, text: string): void {
  seen.delete(abs);
  seen.set(abs, text.length <= KEEP_TEXT_CHARS ? { hash, text } : { hash });
  let total = 0;
  for (const entry of seen.values()) total += entry.text?.length ?? 0;
  for (const [path, entry] of seen) {
    if (total <= KEEP_TOTAL_CHARS) break;
    if (entry.text === undefined) continue;
    total -= entry.text.length;
    seen.set(path, { hash: entry.hash });
  }
}

// The one changed region between the text the model saw and the file now,
// at today's line numbers; undefined when it is too big to show whole.
function describeChange(seenText: string, nowText: string): string | undefined {
  const was = seenText.split("\n");
  const now = nowText.split("\n");
  let head = 0;
  while (head < was.length && head < now.length && was[head] === now[head]) head++;
  let tail = 0;
  const canGrowTail = () => tail < was.length - head && tail < now.length - head;
  while (canGrowTail() && was[was.length - 1 - tail] === now[now.length - 1 - tail]) tail++;
  const removed = was.length - tail - head;
  const added = now.slice(head, now.length - tail);
  if (added.length === 0 && removed === 0) return undefined;
  if (added.length === 0) return `Lines ${head + 1}-${head + removed} as you saw them are gone; the rest is as you saw it.`;
  const replaced = removed === 0 ? `new, after line ${head}` : `they were lines ${head + 1}-${head + removed}`;
  const numbered = added.map((line, i) => `${head + 1 + i}\t${line.replace(/\r$/, "")}`).join("\n");
  const isTooBig = added.length > MAX_CHANGED_LINES || numbered.length > MAX_CHANGE_CHARS;
  if (isTooBig) return undefined;
  return `Lines ${head + 1}-${head + added.length} now read (${replaced}):\n${numbered}\nThe rest is as you saw it.`;
}

// Why changing `abs` is refused, or undefined when it may go ahead. The file
// must be as the model last saw it, so it never overwrites changes it hasn't
// read. A small change is shown in the refusal, and kept as `shown` until the
// model's turn ends (see acceptShownChanges).
function staleReason(abs: string, shownPath: string, seen: Map<string, Seen>, current: Buffer): string | undefined {
  const kept = seen.get(abs);
  const hash = fileHash(current);
  if (kept?.hash === hash) return undefined;
  const readFirst = `${shownPath}: read it first, it changed since you saw it`;
  if (kept?.text === undefined) return readFirst;
  // A model can write a new key file, then swap the real one in under the
  // same path with a command; showing the change would hand it the key. A
  // secret file it created and hasn't seen change can still be rewritten.
  if (isSecretFile(abs)) return readFirst;
  const text = current.toString("utf8");
  const change = describeChange(kept.text, text);
  if (change === undefined) return readFirst;
  kept.shown = { hash, text };
  return `${shownPath} changed since you read it, so this change was not made. ${change}`;
}

// The model reads a refusal only after every call of its message has run, and
// it wrote those calls before. So a change a refusal showed counts as seen from
// its next turn; until then the message's later calls are still refused.
export function acceptShownChanges(seen: Map<string, Seen>): void {
  for (const [abs, entry] of [...seen]) {
    if (entry.shown) remember(seen, abs, entry.shown.hash, entry.shown.text);
  }
}

// Reads `abs` once for both the stale check and the change. No bytes means
// the file doesn't exist yet.
export function readForChange(abs: string, shownPath: string, seen: Map<string, Seen>): { bytes?: Buffer; refusal?: string } {
  if (!existsSync(abs)) return {};
  if (!statSync(abs).isFile()) return { refusal: `${shownPath} is not a regular file` };
  const bytes = readChecked(abs);
  return { bytes, refusal: staleReason(abs, shownPath, seen, bytes) };
}

// Only the changed lines and a little context are stored, with the number of
// the first line kept, so an edit to a large file costs the log little.
// Changes still too big are left out: the UI can't show them usefully.
export function diffDisplay(path: string, before: string, after: string): ToolDisplay | undefined {
  const was = before.split("\n");
  const now = after.split("\n");
  const shorter = Math.min(was.length, now.length);
  let head = 0;
  while (head < shorter && was[head] === now[head]) head++;
  let tail = 0;
  while (tail < shorter - head && was[was.length - 1 - tail] === now[now.length - 1 - tail]) tail++;
  const start = Math.max(head - DIFF_CONTEXT_LINES, 0);
  const cutAtEnd = Math.max(tail - DIFF_CONTEXT_LINES, 0);
  const keptBefore = was.slice(start, was.length - cutAtEnd).join("\n");
  const keptAfter = now.slice(start, now.length - cutAtEnd).join("\n");
  const tooBig = Buffer.byteLength(keptBefore) + Buffer.byteLength(keptAfter) > DIFF_LIMIT_BYTES;
  if (tooBig) return undefined;
  return { type: "diff", path, before: keptBefore, after: keptAfter, line: start + 1 };
}

function lineCount(text: string): number {
  const newlines = text.split("\n").length - 1;
  const hasUnfinishedLine = text !== "" && !text.endsWith("\n");
  return hasUnfinishedLine ? newlines + 1 : newlines;
}

const writeInput = z.object({
  path: z.string().min(1),
  content: z.string(),
});

type WriteInput = z.infer<typeof writeInput>;

export const writeFileTool: ToolDef<WriteInput> = {
  name: "write_file",
  description:
    "Create a new file, or replace the whole content of a file you have read. Parent folders are created. " +
    "For a small change to an existing file, prefer edit_file. An existing file must be read first.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path relative to the workspace (or absolute inside it)" },
      content: { type: "string", description: "The complete new content of the file" },
    },
    required: ["path", "content"],
  },
  parse(input) {
    const result = writeInput.safeParse(input);
    if (!result.success) throw new Error(z.prettifyError(result.error));
    return result.data;
  },
  kind: "edit",
  parallel: false,
  title: (input) => `write ${input.path}`,
  async run(input, ctx) {
    let abs: string;
    try {
      abs = insideWorkspace(ctx.workspace, input.path, "write");
    } catch (error) {
      if (error instanceof OutsideWorkspaceError) return { output: error.message, isError: true };
      throw error;
    }
    const shownPath = shown(ctx.workspace, abs);
    const claimed = ctx.claims?.check(shownPath);
    if (claimed) return { output: claimed, isError: true };
    const { bytes, refusal } = readForChange(abs, shownPath, ctx.seen);
    if (refusal) return { output: refusal, isError: true };

    const existed = bytes !== undefined;
    const before = bytes?.toString("utf8") ?? "";
    mkdirSync(dirname(abs), { recursive: true });
    writeChecked(abs, input.content);
    remember(ctx.seen, abs, fileHash(input.content), input.content);
    ctx.claims?.claim(shownPath);

    const verb = existed ? "Wrote" : "Created";
    return {
      output: `${verb} ${shownPath} (${lineCount(input.content)} lines)`,
      display: diffDisplay(shownPath, before, input.content),
    };
  },
};
