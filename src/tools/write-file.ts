// write_file: create a file or replace one the model has already seen. The
// stale check and the diff are shared with edit_file, so both refuse the same way.
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { ToolDef, ToolDisplay } from "../types.ts";
import { OutsideWorkspaceError, fileHash, insideWorkspace, readChecked, shown, writeChecked } from "./paths.ts";

const DIFF_LIMIT_BYTES = 200 * 1024;

// Why changing `abs` is refused, or undefined when it may go ahead. A file that
// exists must match the hash in `seen`, so the model never overwrites changes
// it hasn't read.
export function staleReason(abs: string, shownPath: string, seen: Map<string, string>): string | undefined {
  if (!existsSync(abs)) return undefined;
  if (!statSync(abs).isFile()) return `${shownPath} is not a regular file`;
  const isFresh = seen.get(abs) === fileHash(readChecked(abs));
  if (isFresh) return undefined;
  return `${shownPath}: read it first, it changed since you saw it`;
}

// Large diffs are left out: the UI can't show them usefully and they bloat the log.
export function diffDisplay(path: string, before: string, after: string): ToolDisplay | undefined {
  const tooBig = Buffer.byteLength(before) + Buffer.byteLength(after) > DIFF_LIMIT_BYTES;
  if (tooBig) return undefined;
  return { type: "diff", path, before, after };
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
    const refusal = ctx.claims?.check(shownPath) ?? staleReason(abs, shownPath, ctx.seen);
    if (refusal) return { output: refusal, isError: true };

    const existed = existsSync(abs);
    const before = existed ? readChecked(abs).toString("utf8") : "";
    mkdirSync(dirname(abs), { recursive: true });
    writeChecked(abs, input.content);
    ctx.seen.set(abs, fileHash(input.content));
    ctx.claims?.claim(shownPath);

    const verb = existed ? "Wrote" : "Created";
    return {
      output: `${verb} ${shownPath} (${lineCount(input.content)} lines)`,
      display: diffDisplay(shownPath, before, input.content),
    };
  },
};
