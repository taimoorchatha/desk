// The tools desk offers the model, and the one place a tool call runs.
// runTool never throws: every failure becomes an "error" result the model can
// read, and every string it returns is capped so one call can't flood history.
import type Anthropic from "@anthropic-ai/sdk";
import { peerTools } from "../peers/tools.ts";
import type { ToolCtx, ToolDef, ToolDisplay } from "../types.ts";
import { changeWorkspaceTool } from "../workspace/tool.ts";
import { editFileTool } from "./edit-file.ts";
import { listFilesTool } from "./list_files.ts";
import { readFileTool } from "./read_file.ts";
import { runCommandTool } from "./run-command.ts";
import { searchTool } from "./search.ts";
import { writeFileTool } from "./write-file.ts";

export const OUTPUT_CAP = 30_000;
// Room kept for the marker, so a capped string is never longer than the cap.
const MARKER_ROOM = 100;

export const builtinTools: ToolDef[] = [
  readFileTool,
  listFilesTool,
  searchTool,
  writeFileTool,
  editFileTool,
  runCommandTool,
  ...peerTools,
  changeWorkspaceTool,
];

// Sorted by name with a plain code-unit compare (not locale-aware), and with a
// fixed key order, so the same tools always give the same request bytes.
export function toApiTools(defs: ToolDef[]): Anthropic.Tool[] {
  const sorted = [...defs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return sorted.map((def) => ({
    name: def.name,
    description: def.description,
    input_schema: def.inputSchema as Anthropic.Tool.InputSchema,
  }));
}

// Keeps the head and the tail: the start says what a result is, the end
// often holds the error or the summary.
export function capText(text: string): string {
  if (text.length <= OUTPUT_CAP) return text;
  const keep = OUTPUT_CAP - MARKER_ROOM;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  const cut = text.length - keep;
  const marker = `\n\n[... ${cut} characters cut from the middle ...]\n\n`;
  return text.slice(0, head) + marker + text.slice(text.length - tail);
}

function capDisplay(display: ToolDisplay): ToolDisplay {
  const capped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(display)) {
    if (typeof value === "string") capped[key] = capText(value);
    else if (Array.isArray(value)) capped[key] = value.map(capText);
    else capped[key] = value;
  }
  return capped as ToolDisplay;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runTool(
  defs: ToolDef[],
  call: { name: string; input: unknown },
  ctx: ToolCtx,
): Promise<{ status: "completed" | "error"; output: string; display?: ToolDisplay }> {
  const def = defs.find((candidate) => candidate.name === call.name);
  if (!def) return { status: "error", output: `There is no tool named ${call.name}.` };

  let input: unknown;
  try {
    input = def.parse(call.input);
  } catch (error) {
    return { status: "error", output: capText(`Invalid input for ${def.name}: ${errorMessage(error)}`) };
  }

  try {
    const result = await def.run(input, ctx);
    const status = result.isError ? "error" : "completed";
    const output = capText(result.output);
    if (!result.display) return { status, output };
    return { status, output, display: capDisplay(result.display) };
  } catch (error) {
    return { status: "error", output: capText(errorMessage(error)) };
  }
}
