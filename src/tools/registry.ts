// The tools desk offers the model, and the one place a tool call runs.
// runTool never throws: every failure becomes an "error" result the model can
// read, and every string it returns is capped so one call can't flood history.
import type Anthropic from "@anthropic-ai/sdk";
import { deskHelpTool } from "../awareness/tool.ts";
import { browserTools } from "../browser/tools.ts";
import { childTools } from "../children/tools.ts";
import { connectorTools } from "../connectors/index.ts";
import { memoryTools } from "../memory/tools.ts";
import { needsYouTool } from "../needs-you/tool.ts";
import { peerTools } from "../peers/tools.ts";
import { skillTool } from "../skills/tool.ts";
import type { EventData, ToolCtx, ToolDef, ToolDisplay, ToolImage } from "../types.ts";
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
const KEPT_HEAD = Math.ceil((OUTPUT_CAP - MARKER_ROOM) / 2);

export const builtinTools: ToolDef[] = [
  readFileTool,
  listFilesTool,
  searchTool,
  writeFileTool,
  editFileTool,
  runCommandTool,
  ...peerTools,
  changeWorkspaceTool,
  deskHelpTool,
  skillTool,
  ...memoryTools,
  ...childTools,
  ...browserTools,
  needsYouTool,
];

// Tools that don't live in desk's code, such as a connector's
// (docs/spec/connectors.md, decision 4). forNewChat gives a new chat its tools
// and what to pin beside them in thread.created; `chosen` names the connectors
// the owner picked for it, absent for every one that is on. forPinned remakes
// a chat's tools from its own pinned copy, so a later change never reaches it.
export type ToolSource = {
  forNewChat(chosen?: string[]): { tools: ToolDef[]; pinned: Record<string, unknown> };
  forPinned(created: EventData["thread.created"]): ToolDef[];
};

// One list, as builtinTools is; a source taken out is off.
export const toolSources: ToolSource[] = [connectorTools];

// The tools a chat can run: the built-ins (or a test's), then each source's.
// A pinned connector tool that no source gives any more, because connectors
// were taken out, is refused in plain words rather than as an unknown tool.
export function runnableTools(created: EventData["thread.created"], base: ToolDef[] = builtinTools): ToolDef[] {
  const defs = [...base, ...toolSources.flatMap((source) => source.forPinned(created))];
  const given = new Set(defs.map((def) => def.name));
  const pinnedNames = (created.connectors ?? []).flatMap((server) => server.tools.map((tool) => tool.name));
  const orphans = pinnedNames.filter((name) => !given.has(name));
  return [...defs, ...orphans.map(connectorsOff)];
}

function connectorsOff(name: string): ToolDef {
  return {
    name,
    description: "",
    inputSchema: { type: "object" },
    parse: (input) => input,
    kind: "other",
    parallel: false,
    checkpoint: false,
    title: () => name,
    run: async () => ({ output: "Connectors are off in this desk.", isError: true }),
  };
}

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
  const tail = keep - KEPT_HEAD;
  const cut = text.length - keep;
  const marker = `\n\n[... ${cut} characters cut from the middle ...]\n\n`;
  // A cut can split an emoji; a lone half would be stored, and sent in every
  // later request of the chat, where strict JSON decoders refuse it.
  return (text.slice(0, KEPT_HEAD) + marker + text.slice(text.length - tail)).toWellFormed();
}

// The view counts lines up to the first change, so a cut must keep that
// change. diffDisplay trims a diff to 3 lines of context before it, so this
// is true unless those lines alone are longer than the head capText keeps.
function cutsBeforeFirstChange(before: string, after: string): boolean {
  const isCut = before.length > OUTPUT_CAP || after.length > OUTPUT_CAP;
  if (!isCut) return false;
  for (let i = 0; i < KEPT_HEAD; i++) {
    if (before[i] !== after[i]) return false;
  }
  return true;
}

// A long diff is cut like any display, with the cut marked, so the owner
// still sees how a big change starts and ends.
export function capDisplay(display: ToolDisplay): ToolDisplay | undefined {
  if (display.type === "diff" && cutsBeforeFirstChange(display.before, display.after)) return undefined;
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

// A small model that names a tool desk doesn't have usually just needs the list.
function unknownToolMessage(defs: ToolDef[], name: string): string {
  const names = defs.map((def) => def.name).sort();
  const usable = names.length > 0 ? names.join(", ") : "none";
  return `There is no tool named ${name}. The tools you can use: ${usable}.`;
}

// OpenAI-style servers send arguments as text; one that isn't a JSON object
// reaches here as the raw string (docs/spec/providers.md, decision 8).
// toWellFormed: a cut through an emoji would leave half a character that strict
// JSON decoders refuse, in this and every later request.
function notAnObjectMessage(toolName: string, input: unknown): string {
  const sent = typeof input === "string" ? input : JSON.stringify(input) ?? String(input);
  return `The arguments for ${toolName} weren't a JSON object: ${sent.slice(0, 200).toWellFormed()}`;
}

type ToolRun = { status: "completed" | "error"; output: string; display?: ToolDisplay; images?: ToolImage[] };

export async function runTool(
  defs: ToolDef[],
  call: { name: string; input: unknown },
  ctx: ToolCtx,
): Promise<ToolRun> {
  const def = defs.find((candidate) => candidate.name === call.name);
  if (!def) return { status: "error", output: capText(unknownToolMessage(defs, call.name)) };

  const isJsonObject = typeof call.input === "object" && call.input !== null && !Array.isArray(call.input);
  if (!isJsonObject) return { status: "error", output: capText(notAnObjectMessage(def.name, call.input)) };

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
    const display = result.display && capDisplay(result.display);
    const ended: ToolRun = { status, output };
    if (display) ended.display = display;
    // Images pass through untouched: calls.ts caps how many a chat keeps.
    if (result.images?.length) ended.images = result.images;
    return ended;
  } catch (error) {
    return { status: "error", output: capText(errorMessage(error)) };
  }
}
