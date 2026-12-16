// read_file: numbered lines of one text file in the workspace. It records the
// file's hash in ctx.seen, which is what lets a later edit refuse a stale file.
import { statSync } from "node:fs";
import { z } from "zod";
import type { ToolDef } from "../types.ts";
import { fileHash, insideWorkspace, readChecked, shown } from "./paths.ts";

const MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_LIMIT = 2000;
// Git's rule: a NUL byte near the start means binary.
const BINARY_SNIFF_BYTES = 8000;

const schema = z.object({
  path: z.string().min(1),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).optional(),
});

type Input = z.infer<typeof schema>;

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
    ctx.seen.set(path, fileHash(bytes));

    const text = bytes.toString("utf8");
    if (text === "") return { output: `${name} is empty.` };
    const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");

    const first = input.offset ?? 1;
    if (first > lines.length) return { output: `${name} has only ${lines.length} lines.`, isError: true };
    const last = Math.min(lines.length, first - 1 + (input.limit ?? DEFAULT_LIMIT));

    const numbered = lines.slice(first - 1, last).map((line, i) => `${first + i}\t${line}`);
    const isPartial = first > 1 || last < lines.length;
    if (isPartial) numbered.push(`(lines ${first}-${last} of ${lines.length}; use offset to read more)`);
    return { output: numbered.join("\n") };
  },
};
