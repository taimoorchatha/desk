// Settings → Guard rails, for the browser: every guard rail's state, the saved
// versions of permissions.json with a way back to each, and the switches of
// the sandbox, skills, YOLO and the terminal.
// Owner routes behind the guard, like every other: no tool, command, peer or
// model can call them. Each write keeps the file as it was as a version.
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config.ts";
import { listPermissionVersions, restorePermissions, writePermissions } from "../permissions/file.ts";
import { guardRailState, type YoloSwitches } from "../permissions/guard-rails.ts";
import { loadYoloSetting, yoloSection } from "../permissions/rules.ts";
import { loadSandboxSwitch, sandboxSection } from "../permissions/sandbox-switch.ts";
import { loadSkillsSwitch, skillsSection } from "../permissions/skills-switch.ts";
import { loadTerminalSetting, terminalSection } from "../permissions/terminal.ts";
import type { Guard } from "./guard.ts";
import { readBody, withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };
// The files default to desk's home; tests point them at a temp folder.
// yolo: see GuardRailDeps; unset, it reads the yolo section of permissionsFile.
// peerCheckOff: desk's start-up test of the sign-in peer check failed (A1-13).
export type GuardRailRouteDeps = { guard: Guard; permissionsFile?: string; settingsFile?: string; yolo?: () => YoloSwitches; peerCheckOff?: boolean };

const restoreBody = z.object({ stamp: z.string().min(1).max(100) });
const sectionBody = z.record(z.string(), z.unknown());

export function createGuardRailRoutes(deps: GuardRailRouteDeps) {
  const permissionsFile = deps.permissionsFile ?? join(config.home, "permissions.json");

  const yolo = deps.yolo ?? (() => loadYoloSetting(permissionsFile));
  // Names this run of desk, so the page can show a hidden "unsandboxed" warning
  // again after a restart (the status answer has nothing that differs per run).
  const startedAt = Date.now();

  // The numbers and switches the form shows. alwaysAsk is left out: its
  // rows are the owner's own words, and the page shows only their count.
  function yoloFields() {
    try {
      const { alwaysAsk, ...fields } = loadYoloSetting(permissionsFile);
      return fields;
    } catch {
      // The file can't be read, so its own row says so and there is no form.
      return null;
    }
  }

  // The terminal's switches for Settings → Terminal. Its shell, the one
  // text field, is an absolute path the section's schema has checked.
  function terminalFields() {
    const { setting, problem } = loadTerminalSetting(permissionsFile);
    return problem ? null : setting;
  }

  // The sandbox's switch as saved, and whether the shell's DESK_UNSANDBOXED=1
  // overrides it for this run. null when desk can't read it: its row says why.
  function sandboxFields() {
    const { on, problem } = loadSandboxSwitch(permissionsFile);
    return problem ? null : { on, shellOff: config.unsandboxed };
  }

  // "Skills run without asking" as saved. null when desk can't read it: its row says why.
  function skillsFields() {
    const { runWithoutAsking, problem } = loadSkillsSwitch(permissionsFile);
    return problem ? null : { runWithoutAsking };
  }

  // The rows, the version stamps, the sandbox's and skills' switches, YOLO's fields and the terminal's:
  // never alwaysAsk or other free text from the file, which the owner may
  // fill with anything.
  function getState(): Response {
    const settingsFile = deps.settingsFile ?? join(config.home, "settings.json");
    const rails = guardRailState({ permissionsFile, settingsFile, yolo, peerCheckOff: deps.peerCheckOff });
    return Response.json({ rails, versions: listPermissionVersions(permissionsFile), sandbox: sandboxFields(), skills: skillsFields(), yolo: yoloFields(), terminal: terminalFields(), startedAt });
  }

  // Fields of one section; null puts a field back to desk's default. The
  // values are checked against the section's own schema, not a copy of it.
  function putSection(name: "sandbox" | "skills" | "yolo" | "terminal", schema: typeof sandboxSection | typeof skillsSection | typeof yoloSection | typeof terminalSection) {
    return async (req: Request): Promise<Response> => {
      const body = await readBody(req, sectionBody);
      if (typeof body === "string") return new Response(body, { status: 400 });
      const entries = Object.entries(body);
      const checked = schema.safeParse(Object.fromEntries(entries.filter(([, value]) => value !== null)));
      if (!checked.success) return new Response(z.prettifyError(checked.error), { status: 400 });
      const reset = entries.filter(([, value]) => value === null).map(([field]) => field);
      // A null skips the check above, so a misspelt key would answer 200 and change nothing.
      const unknownReset = reset.filter((field) => !Object.keys(schema.shape).includes(field));
      if (unknownReset.length > 0) return new Response(`Unrecognized key: ${unknownReset.join(", ")}`, { status: 400 });
      try {
        writePermissions(permissionsFile, (owner) => {
          const section = { ...(owner[name] as object | undefined), ...checked.data } as Record<string, unknown>;
          for (const field of reset) delete section[field];
          return { ...owner, [name]: section };
        });
      } catch (err) {
        return new Response(err instanceof Error ? err.message : String(err), { status: 409 });
      }
      return getState();
    };
  }

  async function postRestore(req: Request): Promise<Response> {
    const body = await readBody(req, restoreBody);
    if (typeof body === "string") return new Response(body, { status: 400 });
    let restored: boolean;
    try {
      restored = restorePermissions(permissionsFile, body.stamp);
    } catch (err) {
      // The version is one desk can't load, so the file stays as it is.
      return new Response(err instanceof Error ? err.message : String(err), { status: 409 });
    }
    if (!restored) return new Response("No such version", { status: 404 });
    return getState();
  }

  const guarded = (handler: (req: Request) => Response | Promise<Response>) => async (req: Request, server: Server) =>
    withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  return {
    "/api/guard-rails": { GET: guarded(getState) },
    "/api/guard-rails/restore": { POST: guarded(postRestore) },
    // Only this route turns the sandbox off: no tool, command, peer or model can call it.
    "/api/guard-rails/sandbox": { PUT: guarded(putSection("sandbox", sandboxSection)) },
    "/api/guard-rails/skills": { PUT: guarded(putSection("skills", skillsSection)) },
    "/api/guard-rails/yolo": { PUT: guarded(putSection("yolo", yoloSection)) },
    "/api/guard-rails/terminal": { PUT: guarded(putSection("terminal", terminalSection)) },
  };
}
