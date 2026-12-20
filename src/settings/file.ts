// The owner's settings file, ~/.desk/settings.json: what new threads start
// with. Every field is optional; no file means the built-in defaults. Every
// write first keeps the file as it was, so any change can be undone.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { agentsSettingSchema } from "../agents/index.ts";
import { endpointsSchema } from "../llm/endpoints.ts";
import type { Effort, ToolDef } from "../types.ts";

const KEPT_VERSIONS = 50;
const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

const effortLevel = z.enum(["low", "medium", "high", "xhigh", "max"]);

// Loose, so keys added later (such as disabledTools) survive a write by an older desk.
const defaultsSchema = z.looseObject({
  model: z.string().min(1).max(200).optional(),
  // The endpoint a new thread starts on; absent means the first that lists the model.
  provider: z.string().min(1).max(50).optional(),
  effort: effortLevel.optional(),
  efforts: z.record(z.string(), effortLevel).optional(),
  workspace: z.string().min(1).optional(),
  title: z.string().min(1).max(200).optional(),
  system: z.string().optional(),
  // New chats start on the model the owner last picked; absent means on (src/settings/last-model.ts).
  followLastModel: z.boolean().optional(),
});

const names = z.array(z.string().min(1).max(200)).max(500);

// Long chats (docs/spec/compaction.md, decision 13): every chat's default,
// read at call time. at and prepareAt are shares of the window and of the
// trigger; a field left out takes the spec's default.
const compactionSchema = z.looseObject({
  auto: z.boolean().optional(),
  at: z.number().min(0.5).max(0.95).optional(),
  maxTokens: z.number().int().min(50_000).optional(),
  prepareAt: z.number().min(0.5).max(0.95).optional(),
  pauseAfterUndo: z.boolean().optional(),
  // Any id: one desk doesn't have falls back to the summary, so a file
  // outlives a removed flavour (decision 18).
  flavour: z.string().min(1).max(100).optional(),
  // "What summaries should keep". Capped so the owner's focus still has room
  // beside it and desk's prompt in Anthropic's 16,384 characters.
  instructions: z.string().max(8_000).optional(),
  // For a model whose window desk can't learn, such as a local server reporting 0.
  windows: z.record(z.string().min(1).max(200), z.number().int().positive()).optional(),
});

// Observational memory (docs/spec/observational-memory.md, decision 11): how
// often the observer runs, when the chat condenses and how much stays word
// for word, when the notes are tidied, and the observer's model. Absent
// fields take the spec's defaults; model absent means the cheapest priced
// model on the chat's own provider.
const observationalSchema = z.looseObject({
  observeEvery: z.number().int().min(2000).max(50_000).optional(),
  condenseAt: z.number().int().min(20_000).optional(),
  keepRaw: z.number().min(0.1).max(0.5).optional(),
  reflectAt: z.number().int().min(10_000).optional(),
  model: z.looseObject({ provider: z.string().min(1).max(50), model: z.string().min(1).max(200) }).optional(),
  promote: z.enum(["ask", "never"]).optional(),
});

// A connector's id is 1 to 20 of a-z, 0-9 and single hyphens, so it can never
// hold `__` and no tool name `<id>__<tool>` can shadow desk's or another's.
export const connectorId = z.string().max(20).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "1 to 20 of a-z, 0-9 and single hyphens");

// One MCP server (docs/spec/connectors.md, decision 3). Its secrets are never
// here: secretEnv names variables whose values sit in credentials.json.
const connectorServer = z.looseObject({
  id: connectorId,
  name: z.string().min(1).max(100),
  kind: z.enum(["remote", "local"]),
  url: z.url({ protocol: /^https?$/ }).max(2000).optional(),
  command: z.array(z.string().min(1).max(4000)).min(1).max(100).optional(),
  env: z.record(z.string().min(1).max(200), z.string().max(4000)).optional(),
  secretEnv: names.optional(),
  on: z.boolean().optional(),
  // Server tool names, as the server lists them; a name it no longer lists is ignored.
  toolsOff: z.array(z.string().min(1).max(500)).max(1000).optional(),
});

const connectorsSchema = z.looseObject({
  servers: z
    .array(connectorServer)
    .max(50)
    .refine((servers) => new Set(servers.map((server) => server.id)).size === servers.length, "two servers have the same id")
    .refine((servers) => servers.every((server) => (server.kind === "remote" ? server.url : server.command)), "a remote server needs a url, a local one a command")
    .optional(),
  maxLocal: z.number().int().min(1).max(32).optional(),
  idleMinutes: z.number().int().min(1).max(1440).optional(),
});

// disabledTools names built-in tools and disabledPackages UI package ids; a
// name desk doesn't have is ignored, so a file outlives a removed tool.
export const settingsSchema = z.looseObject({
  defaults: defaultsSchema.optional(),
  disabledTools: names.optional(),
  disabledPackages: names.optional(),
  // false: new chats get only the owner's system prompt, without desk's
  // awareness block (docs/spec/awareness.md), and a model switch adds no note.
  awareness: z.boolean().optional(),
  // false: no instruction file loads, the new-chat question goes, and the
  // header says "Instructions off" (docs/spec/memory.md, decision 1).
  instructions: z.boolean().optional(),
  // false: new chats get no memory index and pin memory.off (docs/spec/memory.md, decision 1).
  memory: z.boolean().optional(),
  // Model servers beyond Anthropic. Keys are not here: see credentials.json.
  endpoints: endpointsSchema.optional(),
  // "Let ChatGPT chats run in the background", off unless the owner turns it on (docs/spec/chatgpt.md).
  chatgpt: z.looseObject({ background: z.boolean().optional() }).optional(),
  // "Check for updates once a day", on unless the owner turns it off (docs/spec/update.md).
  updates: z.looseObject({ check: z.boolean().optional() }).optional(),
  compaction: compactionSchema.optional(),
  observational: observationalSchema.optional(),
  // The switches for chats on agent programs, each off unless the owner turns
  // it on (docs/spec/acp.md, decision 6). Lazy because src/agents/ reads this
  // file: whichever of the two loads first, both are ready before a parse.
  agents: z.lazy(() => agentsSettingSchema).optional(),
  // MCP servers whose tools new chats get (docs/spec/connectors.md). Their
  // tokens are in credentials.json, their loosened guard rails in permissions.json.
  connectors: connectorsSchema.optional(),
  // When a chat a model started under another finishes and nobody waits
  // (docs/spec/child-chats.md, decision 13): whenDone is the pick a new chat
  // starts with, "worker" when absent; triage is the model
  // the worker asks, absent meaning the cheapest priced one on the parent's provider.
  children: z
    .looseObject({
      whenDone: z.enum(["worker", "note", "continue", "notify"]).optional(),
      triage: z.looseObject({ provider: z.string().min(1).max(50).optional(), model: z.string().min(1).max(200) }).optional(),
    })
    .optional(),
});

export type Settings = z.infer<typeof settingsSchema>;
export type ConnectorServer = z.infer<typeof connectorServer>;
export type BuiltinDefaults = { title: string; model: string; effort: Effort; system: string; workspace: string };
export type Defaults = BuiltinDefaults & { efforts: Record<string, Effort>; provider?: string; followLastModel: boolean };

// A broken file gives no settings and says why; it never throws.
export function readSettings(file: string): { settings: Settings; problem?: string } {
  if (!existsSync(file)) return { settings: {} };
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    return { settings: {}, problem: `${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const result = settingsSchema.safeParse(json);
  if (!result.success) return { settings: {}, problem: `${file}: ${z.prettifyError(result.error)}` };
  return { settings: result.data };
}

export function effectiveDefaults(settings: Settings, builtin: BuiltinDefaults): Defaults {
  const file = settings.defaults ?? {};
  return {
    title: file.title ?? builtin.title,
    model: file.model ?? builtin.model,
    provider: file.provider,
    effort: file.effort ?? builtin.effort,
    efforts: file.efforts ?? {},
    workspace: file.workspace ?? builtin.workspace,
    system: file.system ?? builtin.system,
    followLastModel: file.followLastModel ?? true,
  };
}

// What a new thread pins: every tool the file doesn't turn off. A thread
// already made keeps the tools it pinned, so its requests stay a prefix.
export function enabledTools(settings: Settings, tools: ToolDef[]): ToolDef[] {
  const disabled = new Set(settings.disabledTools ?? []);
  return tools.filter((tool) => !disabled.has(tool.name));
}

// levels: the efforts the model takes, or undefined when the model list
// didn't say. thread.created always carries an effort, so a model that takes
// neither the wanted level nor high keeps the wanted one.
export function effortFor(defaults: Pick<Defaults, "effort" | "efforts">, model: string, levels: Effort[] | undefined): Effort {
  const wanted = defaults.efforts[model] ?? defaults.effort;
  const isRefused = levels !== undefined && !levels.includes(wanted);
  const takesHigh = levels?.includes("high") ?? false;
  if (isRefused && takesHigh) return "high";
  return wanted;
}

function historyFolder(file: string): string {
  return join(dirname(file), "history", "settings");
}

// The saved versions' stamps, newest first.
export function listVersions(file: string): string[] {
  const folder = historyFolder(file);
  if (!existsSync(folder)) return [];
  const stamps = readdirSync(folder).map((name) => name.replace(/\.json$/, ""));
  return stamps.filter((stamp) => STAMP.test(stamp)).sort().reverse();
}

// Keeps the current file as a version, then swaps the new text in whole, so
// a crash leaves either the old file or the new one.
function saveVersionThenWrite(file: string, text: string, now: Date): void {
  if (existsSync(file)) {
    const folder = historyFolder(file);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    // Always after the newest version, so two writes in one millisecond (or a
    // clock set back) still get a version each, in the order they were made.
    const newest = listVersions(file)[0];
    const time = newest ? Math.max(now.getTime(), Date.parse(newest) + 1) : now.getTime();
    writeFileSync(join(folder, `${new Date(time).toISOString()}.json`), readFileSync(file), { mode: 0o600 });
    for (const old of listVersions(file).slice(KEPT_VERSIONS)) rmSync(join(folder, `${old}.json`));
  }
  const temp = `${file}.tmp`;
  writeFileSync(temp, text, { mode: 0o600 });
  renameSync(temp, file);
}

export function writeSettings(file: string, settings: Settings, now = new Date()): void {
  saveVersionThenWrite(file, `${JSON.stringify(settings, null, 2)}\n`, now);
}

// Brings back a saved version exactly as it was. Returns false for an unknown stamp.
export function restoreVersion(file: string, stamp: string, now = new Date()): boolean {
  if (!listVersions(file).includes(stamp)) return false;
  const text = readFileSync(join(historyFolder(file), `${stamp}.json`), "utf8");
  saveVersionThenWrite(file, text, now);
  return true;
}
