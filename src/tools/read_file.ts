// read_file: numbered lines of one text file in the workspace. It records the
// file's hash in ctx.seen, which is what lets a later edit refuse a stale file.
import { statSync } from "node:fs";
import { z } from "zod";
import type { ToolDef } from "../types.ts";
import { fileHash, insideWorkspace, readChecked, shown } from "./paths.ts";
import { remember } from "./write-file.ts";

const MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_LIMIT = 2000;
// Git's rule: a NUL byte near the start means binary.
const BINARY_SNIFF_BYTES = 8000;
// Under runTool's 30,000-character cap, so a read ends at a whole line with a
// hint to read on, rather than losing its middle to the cap.
const CHAR_BUDGET = 24_000;
const LONG_LINE = 2000;

// One minified line could otherwise fill the whole budget.
function clipped(line: string): string {
  if (line.length <= LONG_LINE) return line;
  const more = (line.length - LONG_LINE).toLocaleString("en-US");
  return `${line.slice(0, LONG_LINE)}… [${more} more characters on this line]`;
}

const schema = z.object({
  path: z.string().min(1),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).optional(),
});

type Input = z.infer<typeof schema>;

// "crlf" only when every line break is CRLF. edit_file then matches and edits
// the file as if it were LF, and writes CRLF back.
export function lineEndings(text: string): "lf" | "crlf" | "mixed" {
  const crlf = text.split("\r\n").length - 1;
  if (crlf === 0) return "lf";
  const lf = text.split("\n").length - 1;
  return lf === crlf ? "crlf" : "mixed";
}

export const readFileTool: ToolDef<Input> = {
  name: "read_file",
  description:
    "Read a text file in the workspace. Returns numbered lines. Use offset and limit to read part of a long file. Read a file before you edit or overwrite it.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the workspace." },
      offset: { type: "integer", minimum: 1, description: "First line to read, counting from 1. Default 1." },
      limit: { type: "integer", minimum: 1, description: `Most lines to return. Default ${DEFAULT_LIMIT}.` },
    },
    required: ["path"],
  },
  parse(input) {
    const result = schema.safeParse(input);
    if (!result.success) throw new Error(z.prettifyError(result.error));
    return result.data;
  },
  kind: "read",
  parallel: true,
  title: (input) => `read ${input.path}`,

  async run(input, ctx) {
    const path = insideWorkspace(ctx.workspace, input.path, "read", ctx.readEnvFiles);
    const name = shown(ctx.workspace, path);
    // Stat before opening: opening a FIFO would block until a writer shows up.
    const stats = statSync(path);
    if (!stats.isFile()) return { output: `${name} is not a regular file, so it can't be read.`, isError: true };
    if (stats.size > MAX_BYTES) {
      return { output: `${name} is ${stats.size} bytes, over the 2 MB limit. Use search to find the part you need.`, isError: true };
    }

    const bytes = readChecked(path);
    if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
      return { output: `${name} looks like a binary file, so it can't be read as text.`, isError: true };
    }
    const text = bytes.toString("utf8");
    remember(ctx.seen, path, fileHash(bytes), text);
    if (text === "") return { output: `${name} is empty.` };
    const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");

    const first = input.offset ?? 1;
    if (first > lines.length) return { output: `${name} has only ${lines.length} lines.`, isError: true };
    const last = Math.min(lines.length, first - 1 + (input.limit ?? DEFAULT_LIMIT));

    const withoutCr = (line: string) => (line.endsWith("\r") ? line.slice(0, -1) : line);
    const numbered: string[] = [];
    let used = 0;
    let shownLast = first - 1;
    for (let n = first; n <= last; n++) {
      const row = `${n}\t${clipped(withoutCr(lines[n - 1]!))}`;
      const isOverBudget = numbered.length > 0 && used + row.length + 1 > CHAR_BUDGET;
      if (isOverBudget) break;
      numbered.push(row);
      used += row.length + 1;
      shownLast = n;
    }
    const isPartial = first > 1 || shownLast < lines.length;
    const next = shownLast < lines.length ? `; next: offset=${shownLast + 1}` : "";
    if (isPartial) numbered.push(`(lines ${first}-${shownLast} of ${lines.length}${next})`);
    if (lineEndings(text) === "crlf") numbered.push("(CRLF line endings; edit_file keeps them)");
    return { output: numbered.join("\n") };
  },
};
