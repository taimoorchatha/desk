// edit_file: replace exact text in a file the model has seen. An exact match
// is required; a miss reports how close it came instead of guessing a fix.
import { z } from "zod";
import type { ToolCtx, ToolDef, ToolResult } from "../types.ts";
import { OutsideWorkspaceError, fileHash, insideWorkspace, shown, writeChecked } from "./paths.ts";
import { lineEndings } from "./read_file.ts";
import { diffDisplay, readForChange, remember } from "./write-file.ts";

// Lines of the file that equal a line of old_text once surrounding whitespace
// is ignored: usually an indentation or trailing-space mistake.
function nearMisses(text: string, oldText: string): number {
  const wanted = new Set(oldText.split("\n").map((line) => line.trim()).filter((line) => line !== ""));
  return text.split("\n").filter((line) => wanted.has(line.trim())).length;
}

// Where each occurrence of `part` starts, overlapping ones included, so a
// `line` can pick any place old_text really starts.
function matchStarts(text: string, part: string): number[] {
  const starts: number[] = [];
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + 1)) starts.push(at);
  return starts;
}

// The line `index` falls on, numbered as read_file numbers them.
function lineAt(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

// The line each start falls on, in one pass over the text.
function linesOf(text: string, starts: number[]): number[] {
  let line = 1;
  let previous = 0;
  return starts.map((start) => {
    line += text.slice(previous, start).split("\n").length - 1;
    previous = start;
    return line;
  });
}

// The start of the window, old_text's length in lines, whose lines most often
// equal old_text's line for line once surrounding whitespace is ignored.
function closestWindow(fileLines: string[], oldLines: string[]): number | undefined {
  const file = fileLines.map((line) => line.trim());
  const wanted = oldLines.map((line) => line.trim());
  let best: number | undefined;
  let bestScore = 0;
  const lastStart = Math.max(0, file.length - wanted.length);
  for (let start = 0; start <= lastStart; start++) {
    let score = 0;
    for (const [i, line] of wanted.entries()) if (line !== "" && file[start + i] === line) score++;
    if (score <= bestScore) continue;
    best = start;
    bestScore = score;
  }
  return best;
}

// Said when lines that match once trimmed differ in tabs against spaces.
function indentNote(fileLines: string[], oldLines: string[], start: number): string {
  const indent = (line: string) => line.slice(0, line.length - line.trimStart().length);
  for (const [i, oldLine] of oldLines.entries()) {
    const fileLine = fileLines[start + i] ?? "";
    const isSameText = fileLine.trim() === oldLine.trim() && fileLine.trim() !== "";
    const oldTabs = indent(oldLine).includes("\t");
    const fileTabs = indent(fileLine).includes("\t");
    const bothIndented = indent(oldLine) !== "" && indent(fileLine) !== "";
    if (!isSameText || !bothIndented || oldTabs === fileTabs) continue;
    return oldTabs ? " old_text indents with tabs where the file uses spaces." : " old_text indents with spaces where the file uses tabs.";
  }
  return "";
}

// A miss shows the closest lines, so the model can resend without a read.
function missMessage(shownPath: string, view: string, oldText: string, newText: string, isMixed: boolean): string {
  let output = `old_text was not found in ${shownPath}. ${nearMisses(view, oldText)} lines match a line of it when surrounding whitespace is ignored.`;
  const appliedAt = newText === "" ? -1 : view.indexOf(newText);
  if (appliedAt !== -1) output += ` new_text already appears at line ${lineAt(view, appliedAt)}; the edit may already be applied.`;
  if (isMixed) output += " This file mixes CRLF and LF line endings.";
  const fileLines = view.split("\n");
  const oldLines = oldText.split("\n");
  const start = closestWindow(fileLines, oldLines);
  if (start === undefined) return `${output} Read the file again and copy the text exactly.`;
  const shownLines = fileLines.slice(start, start + Math.min(8, oldLines.length));
  const numbered = shownLines.map((line, i) => `${start + i + 1}\t${line.replace(/\r$/, "")}`).join("\n");
  return `${output}${indentNote(fileLines, oldLines, start)} The closest lines are:\n${numbered}\nCopy the text exactly from them.`;
}

const LINE_NUMBER = /^(\d+)\t/;

// old_text with read_file's "N\t" prefixes removed, only when that is certain:
// every non-empty line has one, the numbers count up from the first line, and
// the stripped text occurs exactly once, starting on that first line. So data
// that merely looks numbered (a TSV file) is never stripped by guesswork.
function withoutLineNumbers(text: string, oldText: string): string | undefined {
  const lines = oldText.split("\n");
  const first = Number(lines[0]?.match(LINE_NUMBER)?.[1]);
  if (!first) return undefined;
  for (const [i, line] of lines.entries()) {
    if (line === "") continue;
    if (Number(line.match(LINE_NUMBER)?.[1]) !== first + i) return undefined;
  }
  const stripped = lines.map((line) => line.replace(LINE_NUMBER, "")).join("\n");
  if (stripped === "") return undefined;
  const starts = matchStarts(text, stripped);
  if (starts.length !== 1) return undefined;
  const startsLine = starts[0] === 0 || text[starts[0]! - 1] === "\n";
  const isOnFirstLine = startsLine && lineAt(text, starts[0]!) === first;
  return isOnFirstLine ? stripped : undefined;
}

// new_text loses its prefixes too, but only alongside old_text and only when
// every non-empty line has one.
function withoutAllLineNumbers(text: string): string {
  const lines = text.split("\n");
  const isNumbered = lines.every((line) => line === "" || LINE_NUMBER.test(line));
  return isNumbered ? lines.map((line) => line.replace(LINE_NUMBER, "")).join("\n") : text;
}

const editInput = z.object({
  path: z.string().min(1),
  old_text: z.string().min(1),
  new_text: z.string(),
  replace_all: z.boolean().optional(),
  line: z.number().int().min(1).optional(),
});

type EditInput = z.infer<typeof editInput>;

async function editOnce(input: EditInput, ctx: ToolCtx): Promise<ToolResult> {
  if (input.old_text === input.new_text) {
    return { output: "old_text and new_text are the same, so the edit would change nothing.", isError: true };
  }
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
  if (!bytes) return { output: `${shownPath} does not exist; use write_file to create it`, isError: true };

  const before = bytes.toString("utf8");
  // Decoding replaces invalid bytes with U+FFFD, so writing the text back
  // would silently corrupt the rest of the file.
  const isValidUtf8 = Buffer.from(before).equals(bytes);
  if (!isValidUtf8) {
    return { output: `${shownPath} is not valid UTF-8; edit_file can't change it safely`, isError: true };
  }
  if (before === "") return { output: `${shownPath} is empty; use write_file`, isError: true };

  // A CRLF file is edited in its LF view, which is also what read_file shows.
  const endings = lineEndings(before);
  const isCrlf = endings === "crlf";
  const view = isCrlf ? before.replaceAll("\r\n", "\n") : before;
  let oldText = isCrlf ? input.old_text.replaceAll("\r\n", "\n") : input.old_text;
  let newText = isCrlf ? input.new_text.replaceAll("\r\n", "\n") : input.new_text;
  let note = "";

  let starts = matchStarts(view, oldText);
  const stripped = starts.length === 0 ? withoutLineNumbers(view, oldText) : undefined;
  if (stripped !== undefined) {
    oldText = stripped;
    newText = withoutAllLineNumbers(newText);
    starts = matchStarts(view, oldText);
    note = "\nRemoved read_file line numbers from old_text before matching.";
  }
  if (starts.length === 0) {
    return { output: missMessage(shownPath, view, oldText, newText, endings === "mixed"), isError: true };
  }

  const startLines = linesOf(view, starts);
  const lineIndex = input.line === undefined ? -1 : startLines.indexOf(input.line);
  const picked = starts.length === 1 ? starts[0] : starts[lineIndex];
  const isAmbiguous = picked === undefined && !input.replace_all;
  if (isAmbiguous) {
    const listed = startLines.slice(0, 5).join(", ") + (starts.length > 5 ? ", ..." : "");
    const given = input.line === undefined ? "" : ` None starts at line ${input.line}.`;
    const output =
      `old_text matches ${starts.length} places in ${shownPath}, starting at lines ${listed}.${given} ` +
      "Set line to pick one, include more surrounding lines so it matches exactly one, or set replace_all.";
    return { output, isError: true };
  }
  const isLineWrong = starts.length === 1 && input.line !== undefined && input.line !== startLines[0];
  if (isLineWrong) note += `\nline ${input.line} was given, but the only match starts at line ${startLines[0]}.`;

  // split/join and slices rather than String.replace, so "$&" in new_text stays literal.
  const pieces = view.split(oldText);
  const afterView = input.replace_all
    ? pieces.join(newText)
    : view.slice(0, picked) + newText + view.slice(picked! + oldText.length);
  const after = isCrlf ? afterView.replaceAll("\n", "\r\n") : afterView;
  writeChecked(abs, after);
  remember(ctx.seen, abs, fileHash(after), after);
  ctx.claims?.claim(shownPath);
  return {
    output: `Edited ${shownPath}: replaced ${input.replace_all ? pieces.length - 1 : 1} occurrence(s)${note}`,
    display: diffDisplay(shownPath, before, after),
  };
}

// The last refused input per thread. Resending the same refused edit can't
// succeed, so the third time in a row the model is told to stop.
const lastRefusal = new Map<string, { input: string; count: number }>();

function guardRepeats(thread: string, input: EditInput, result: ToolResult): ToolResult {
  if (!result.isError) {
    lastRefusal.delete(thread);
    return result;
  }
  const key = JSON.stringify(input);
  const previous = lastRefusal.get(thread);
  const count = previous?.input === key ? previous.count + 1 : 1;
  lastRefusal.set(thread, { input: key, count });
  if (count < 3) return result;
  return { ...result, output: `${result.output} This is the third identical refused edit in a row: stop and re-read the file.` };
}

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
      line: { type: "integer", minimum: 1, description: "Line where old_text starts, as read_file numbers it; picks one of several matches" },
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
    const result = await editOnce(input, ctx);
    return guardRepeats(ctx.thread, input, result);
  },
};
