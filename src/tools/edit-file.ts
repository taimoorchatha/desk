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

const oneEdit = z.object({
  old_text: z.string().min(1),
  new_text: z.string(),
  replace_all: z.boolean().optional(),
  line: z.number().int().min(1).optional(),
});

// Either one edit at the top level, as before edits[] existed, or a list.
const editInput = oneEdit.partial().extend({
  path: z.string().min(1),
  edits: z.array(oneEdit).min(1).max(50).optional(),
});

type OneEdit = z.infer<typeof oneEdit>;
type EditInput = { path: string; edits: OneEdit[] };

// A stretch of the original view that one edit replaces with `text`.
type Range = { start: number; end: number; text: string; edit: number };
type Placement = { ranges: Range[]; notes: string[] } | { refusal: string };
type FileView = { view: string; shownPath: string; isCrlf: boolean; isMixed: boolean };

async function editOnce(input: EditInput, ctx: ToolCtx): Promise<ToolResult> {
  const count = input.edits.length;
  const noOp = input.edits.findIndex((edit) => edit.old_text === edit.new_text);
  if (noOp !== -1) {
    const which = count === 1 ? "" : `Edit ${noOp + 1} of ${count}: `;
    return { output: `${which}old_text and new_text are the same, so the edit would change nothing.`, isError: true };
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
  const file = { view: isCrlf ? before.replaceAll("\r\n", "\n") : before, shownPath, isCrlf, isMixed: endings === "mixed" };
  const placements = input.edits.map((edit, i) => place(file, edit, i));
  const refused = refusalOf(file, placements);
  if (refused !== undefined) return { output: refused, isError: true };

  // Slices rather than String.replace, so "$&" in new_text stays literal.
  const ranges = sortedRanges(placements);
  let afterView = "";
  let at = 0;
  let line = 1;
  const changes: Change[] = [];
  for (const range of ranges) {
    const kept = file.view.slice(at, range.start);
    line += newlines(kept);
    const first = line;
    line += newlines(range.text);
    // Text that ends in a newline ends on the line before the next one.
    changes.push({ first, last: range.text.endsWith("\n") ? line - 1 : line });
    afterView += kept + range.text;
    at = range.end;
  }
  afterView += file.view.slice(at);
  const after = isCrlf ? afterView.replaceAll("\n", "\r\n") : afterView;
  writeChecked(abs, after);
  remember(ctx.seen, abs, fileHash(after), after);
  ctx.claims?.claim(shownPath);

  const notes = placements.flatMap((placement, i) => {
    const own = "notes" in placement ? placement.notes : [];
    return own.map((note) => (count === 1 ? `\n${note}` : `\nEdit ${i + 1}: ${note}`));
  });
  const header = count === 1 ? `Edited ${shownPath}` : `Edited ${shownPath} (${count} edits)`;
  const snippet = changedLines(afterView, changes);
  const shownChange = snippet === "" ? "" : `\n${snippet}`;
  return {
    output: `${header}: replaced ${ranges.length} occurrence(s)${notes.join("")}${shownChange}`,
    display: diffDisplay(shownPath, before, after),
  };
}

// Lines of the edited file, first to last, as they read after the edit.
type Change = { first: number; last: number };

const SNIPPET_LINES = 40;
const CONTEXT_LINES = 2;
const LONG_LINE = 2000;

function newlines(text: string): number {
  return text.split("\n").length - 1;
}

// Clipped as read_file clips them, so one minified line can't fill the result.
function clipped(line: string): string {
  if (line.length <= LONG_LINE) return line;
  const more = (line.length - LONG_LINE).toLocaleString("en-US");
  return `${line.slice(0, LONG_LINE)}… [${more} more characters on this line]`;
}

// The changed lines with 2 lines of context, numbered as read_file numbers
// them, so a slip in indentation or placement shows without another read.
// Whole regions are shown in file order until 40 lines are used.
function changedLines(afterView: string, changes: Change[]): string {
  if (afterView === "") return "";
  const lines = afterView.split("\n");
  const lineCount = afterView.endsWith("\n") ? lines.length - 1 : lines.length;
  const rows: string[] = [];
  let used = 0;
  let shownTo = 0;
  let shownChanges = 0;
  for (const change of changes) {
    const from = Math.max(change.first - CONTEXT_LINES, shownTo + 1);
    const to = Math.min(change.last + CONTEXT_LINES, lineCount);
    const room = SNIPPET_LINES - used;
    // The first region is always shown, cut to 40 lines if it must be.
    const fits = to - from + 1 <= room;
    if (!fits && used > 0) break;
    if (shownTo > 0 && from > shownTo + 1) rows.push("...");
    const end = Math.min(to, from + room - 1);
    for (let n = from; n <= end; n++) rows.push(`${n}\t${clipped(lines[n - 1]!.replace(/\r$/, ""))}`);
    used += Math.max(0, end - from + 1);
    shownTo = Math.max(shownTo, end);
    shownChanges++;
    if (end < to) {
      rows.push(`(… lines ${end + 1}-${to} not shown)`);
      break;
    }
  }
  const more = changes.length - shownChanges;
  if (more > 0) rows.push(`(… ${more} more changes)`);
  return rows.join("\n");
}

// Where each occurrence of `part` starts when they are replaced left to
// right, so overlapping occurrences count once, as replace_all changes them.
function separateStarts(text: string, part: string): number[] {
  const starts: number[] = [];
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + part.length)) starts.push(at);
  return starts;
}

// Where one edit lands in the original view, or why it can't.
function place(file: FileView, input: OneEdit, index: number): Placement {
  const { view, shownPath, isCrlf } = file;
  let oldText = isCrlf ? input.old_text.replaceAll("\r\n", "\n") : input.old_text;
  let newText = isCrlf ? input.new_text.replaceAll("\r\n", "\n") : input.new_text;
  const notes: string[] = [];

  let starts = matchStarts(view, oldText);
  const stripped = starts.length === 0 ? withoutLineNumbers(view, oldText) : undefined;
  if (stripped !== undefined) {
    oldText = stripped;
    newText = withoutAllLineNumbers(newText);
    starts = matchStarts(view, oldText);
    notes.push("Removed read_file line numbers from old_text before matching.");
  }
  if (starts.length === 0) return { refusal: missMessage(shownPath, view, oldText, newText, file.isMixed) };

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
    return { refusal: output };
  }
  const isLineWrong = starts.length === 1 && input.line !== undefined && input.line !== startLines[0];
  if (isLineWrong) notes.push(`line ${input.line} was given, but the only match starts at line ${startLines[0]}.`);

  const chosen = input.replace_all ? separateStarts(view, oldText) : [picked!];
  const ranges = chosen.map((start) => ({ start, end: start + oldText.length, text: newText, edit: index }));
  return { ranges, notes };
}

// Every edit was matched against the original text, so all must land before
// any is applied: a failure or an overlap names the edits and writes nothing.
function refusalOf(file: FileView, placements: Placement[]): string | undefined {
  const count = placements.length;
  const refusals = placements.flatMap((placement, i) => ("refusal" in placement ? [{ n: i + 1, text: placement.refusal }] : []));
  const fine = placements.flatMap((placement, i) => ("refusal" in placement ? [] : [i + 1]));
  if (refusals.length > 0 && count === 1) return refusals[0]!.text;
  const overlap = firstOverlap(placements);
  if (refusals.length > 0) {
    const reasons = refusals.map((refusal) => `Edit ${refusal.n} of ${count}: ${refusal.text}`);
    // Placed edits that overlap would not have applied either, so say that instead.
    let others = fine.length === 0 ? "No edit would have applied." : `Edits ${fine.join(", ")} would have applied.`;
    if (overlap) others = `Edits ${overlap.first} and ${overlap.second} also overlap at line ${lineAt(file.view, overlap.start)}.`;
    return `${reasons.join("\n")}\nNothing was written. ${others}`;
  }
  if (!overlap) return undefined;
  return (
    `Edits ${overlap.first} and ${overlap.second} overlap in ${file.shownPath} at line ${lineAt(file.view, overlap.start)}, ` +
    "so nothing was written. Make them one edit."
  );
}

// The first two placed edits that overlap, numbered from 1, and where.
function firstOverlap(placements: Placement[]): { first: number; second: number; start: number } | undefined {
  const ranges = sortedRanges(placements);
  for (let i = 1; i < ranges.length; i++) {
    const [previous, next] = [ranges[i - 1]!, ranges[i]!];
    if (next.start >= previous.end) continue;
    const first = Math.min(previous.edit, next.edit) + 1;
    const second = Math.max(previous.edit, next.edit) + 1;
    return { first, second, start: next.start };
  }
  return undefined;
}

function sortedRanges(placements: Placement[]): Range[] {
  return placements.flatMap((placement) => ("ranges" in placement ? placement.ranges : [])).sort((a, b) => a.start - b.start);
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
      edits: {
        type: "array",
        minItems: 1,
        maxItems: 50,
        description: "Several changes to this file, instead of old_text and new_text. Each is matched against the file as it is now, so their order doesn't matter; if any fails, none is made.",
        items: {
          type: "object",
          properties: { old_text: { type: "string" }, new_text: { type: "string" }, replace_all: { type: "boolean" }, line: { type: "integer", minimum: 1 } },
          required: ["old_text", "new_text"],
        },
      },
    },
    required: ["path"],
  },
  parse(input) {
    const result = editInput.safeParse(input);
    if (!result.success) throw new Error(z.prettifyError(result.error));
    const { path, edits, ...single } = result.data;
    const hasSingle = Object.values(single).some((value) => value !== undefined);
    if (edits && hasSingle) throw new Error("Give either edits or old_text and new_text, not both.");
    if (edits) return { path, edits };
    const { old_text, new_text } = single;
    if (old_text === undefined || new_text === undefined) throw new Error("old_text and new_text are required, unless edits is given.");
    return { path, edits: [{ ...single, old_text, new_text }] };
  },
  kind: "edit",
  parallel: false,
  title: (input) => `edit ${input.path}`,
  async run(input, ctx) {
    const result = await editOnce(input, ctx);
    return guardRepeats(ctx.thread, input, result);
  },
};
