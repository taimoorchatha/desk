// edit_file: replace exact text in a file the model has seen. An exact match
// is required; a miss reports how close it came instead of guessing a fix.
import { existsSync } from "node:fs";
import { z } from "zod";
import type { ToolDef } from "../types.ts";
import { OutsideWorkspaceError, fileHash, insideWorkspace, readChecked, shown, writeChecked } from "./paths.ts";
import { diffDisplay, staleReason } from "./write-file.ts";

// Lines of the file that equal a line of old_text once surrounding whitespace
// is ignored: usually an indentation or trailing-space mistake.
function nearMisses(text: string, oldText: string): number {
  const wanted = new Set(oldText.split("\n").map((line) => line.trim()).filter((line) => line !== ""));
  return text.split("\n").filter((line) => wanted.has(line.trim())).length;
}

const editInput = z.object({
  path: z.string().min(1),
  old_text: z.string().min(1),
  new_text: z.string(),
  replace_all: z.boolean().optional(),
});

type EditInput = z.infer<typeof editInput>;

export const editFileTool: ToolDef<EditInput> = {
  name: "edit_file",
  description:
    "Change part of a file you have read by replacing old_text with new_text. old_text must match the file " +
    "exactly, including whitespace, and only once; add surrounding lines to make it unique, or set " +
    "replace_all to change every occurrence.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path relative to the workspace (or absolute inside it)" },
      old_text: { type: "string", description: "Exact text to replace, copied from the file" },
      new_text: { type: "string", description: "Text to put in its place" },
      replace_all: { type: "boolean", description: "Replace every occurrence instead of exactly one" },
    },
    required: ["path", "old_text", "new_text"],
  },
  parse(input) {
    const result = editInput.safeParse(input);
    if (!result.success) throw new Error(z.prettifyError(result.error));
    return result.data;
  },
  kind: "edit",
  parallel: false,
  title: (input) => `edit ${input.path}`,
  async run(input, ctx) {
    let abs: string;
    try {
      abs = insideWorkspace(ctx.workspace, input.path, "write");
    } catch (error) {
      if (error instanceof OutsideWorkspaceError) return { output: error.message, isError: true };
      throw error;
    }
    const shownPath = shown(ctx.workspace, abs);
    if (!existsSync(abs)) return { output: `${shownPath} does not exist; use write_file to create it`, isError: true };
    const refusal = ctx.claims?.check(shownPath) ?? staleReason(abs, shownPath, ctx.seen);
    if (refusal) return { output: refusal, isError: true };

    const bytes = readChecked(abs);
    const before = bytes.toString("utf8");
    // Decoding replaces invalid bytes with U+FFFD, so writing the text back
    // would silently corrupt the rest of the file.
    const isValidUtf8 = Buffer.from(before).equals(bytes);
    if (!isValidUtf8) {
      return { output: `${shownPath} is not valid UTF-8; edit_file can't change it safely`, isError: true };
    }

    // split/join rather than String.replace, so "$&" in new_text stays literal.
    const pieces = before.split(input.old_text);
    const matches = pieces.length - 1;
    if (matches === 0) {
      const near = nearMisses(before, input.old_text);
      const output =
        `old_text was not found in ${shownPath}. ${near} lines match a line of it when surrounding ` +
        "whitespace is ignored. Read the file again and copy the text exactly.";
      return { output, isError: true };
    }
    const isAmbiguous = matches > 1 && !input.replace_all;
    if (isAmbiguous) {
      const output =
        `old_text matches ${matches} places in ${shownPath}. Include more surrounding lines so it ` +
        "matches exactly one, or set replace_all.";
      return { output, isError: true };
    }

    const after = pieces.join(input.new_text);
    writeChecked(abs, after);
    ctx.seen.set(abs, fileHash(after));
    ctx.claims?.claim(shownPath);
    return {
      output: `Edited ${shownPath}: replaced ${matches} occurrence(s)`,
      display: diffDisplay(shownPath, before, after),
    };
  },
};
