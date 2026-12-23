// The owner's settings, through the browser: read, save and restore
// ~/.desk/settings.json. ~/.desk is hidden from sandboxed commands, so only
// the owner, through these routes, changes it; a model can't.
import { join } from "node:path";
import { installed } from "../browser/install.ts";
import { browserTools } from "../browser/tools.ts";
import { z } from "zod";
import { config } from "../config.ts";
import { type Defaults, effectiveDefaults, enabledTools, listVersions, readSettings, restoreVersion, settingsSchema, writeSettings } from "../settings/file.ts";
import { lastModelFile, readLastModel, withLastModel } from "../settings/last-model.ts";
import { isMemoryOff } from "../memory/section.ts";
import { memoryTools } from "../memory/tools.ts";
import { isSkillsOff } from "../skills/section.ts";
import { skillTool } from "../skills/tool.ts";
import { builtinTools, toolSources } from "../tools/registry.ts";
import type { ToolDef } from "../types.ts";
import { type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };

const putBody = z.object({ settings: settingsSchema });
const restoreBody = z.object({ stamp: z.string().min(1).max(100) });

// Tests point deps.settingsFile at a temp folder; desk itself uses its home.
export function settingsFile(deps: HttpDeps): string {
  return deps.settingsFile ?? join(config.home, "settings.json");
}

// Read on every call, so a save applies to the next new thread at once.
export function newThreadDefaults(deps: HttpDeps): Defaults {
  return effectiveDefaults(readSettings(settingsFile(deps)).settings, deps.defaults);
}

// The built-ins the owner left on, then each tool source's for this chat, with
// what the sources pin beside them. `chosen`: the connectors the owner picked.
// A chat's tools are fixed when it is made, so it gets the browser's only if
// Chromium is installed by then (docs/spec/browser.md, "The tools"). A chat
// started without saved memories, or made while memory is off, gets none of
// memory's tools (docs/spec/memory.md, decision 1). Off is decided as the
// memory section decides it, so a chat that pins memory.off never has them.
// Skills turned off take the skill tool with the catalogue (docs/spec/m5a.md).
export function newThreadTools(deps: HttpDeps, chosen?: string[], options: { memory?: false } = {}): { tools: ToolDef[]; pinned: Record<string, unknown> } {
  const settings = readSettings(settingsFile(deps)).settings;
  let tools = enabledTools(settings, builtinTools);
  if (!installed()) {
    const browser = new Set(browserTools.map((tool) => tool.name));
    tools = tools.filter((tool) => !browser.has(tool.name));
  }
  const isOff = isMemoryOff(settings) || options.memory === false;
  if (isOff) tools = tools.filter((tool) => !memoryTools.includes(tool));
  if (isSkillsOff(settings)) tools = tools.filter((tool) => tool !== skillTool);
  let pinned: Record<string, unknown> = {};
  for (const source of toolSources) {
    const forChat = source.forNewChat(chosen);
    tools.push(...forChat.tools);
    pinned = { ...pinned, ...forChat.pinned };
  }
  return { tools, pinned };
}

export function createSettingsRoutes(deps: HttpDeps) {
  function getSettings(): Response {
    const file = settingsFile(deps);
    const { settings, problem } = readSettings(file);
    // The pick isn't checked against the model list here: the page's first
    // render waits for this answer, and the list is a network call. The New
    // thread panel checks it against its own list, and postThread on the server.
    const pick = readLastModel(lastModelFile(file));
    const effective = { defaults: withLastModel(effectiveDefaults(settings, deps.defaults), pick) };
    // Every built-in tool's name, so the page can offer a switch for each.
    const tools = builtinTools.map((tool) => tool.name);
    return Response.json({ effective, file: settings, problem: problem ?? null, versions: listVersions(file), tools });
  }

  // Top-level keys the body leaves out are kept as the file has them, so
  // the "New threads" section never drops another package's settings.
  async function putSettings(req: Request): Promise<Response> {
    const body = await readBody(req, putBody);
    if (typeof body === "string") return new Response(body, { status: 400 });
    const file = settingsFile(deps);
    writeSettings(file, { ...readSettings(file).settings, ...body.settings });
    return getSettings();
  }

  async function postRestore(req: Request): Promise<Response> {
    const body = await readBody(req, restoreBody);
    if (typeof body === "string") return new Response(body, { status: 400 });
    if (!restoreVersion(settingsFile(deps), body.stamp)) return new Response("No such version", { status: 404 });
    return getSettings();
  }

  function guarded(handler: (req: Request) => Response | Promise<Response>) {
    return async (req: Request, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  }

  return {
    "/api/settings": { GET: guarded(getSettings), PUT: guarded(putSettings) },
    "/api/settings/restore": { POST: guarded(postRestore) },
  };
}
