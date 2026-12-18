// Settings → Guard rails, for the browser: every guard rail's state, the saved
// versions of permissions.json with a way back to each, and YOLO's switches.
// Owner routes behind the guard, like every other: no tool, command, peer or
// model can call them. Each write keeps the file as it was as a version.
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config.ts";
import { listPermissionVersions, restorePermissions, writePermissions } from "../permissions/file.ts";
import { guardRailState, type YoloSwitches } from "../permissions/guard-rails.ts";
import { loadYoloSetting, yoloSection } from "../permissions/rules.ts";
import type { Guard } from "./guard.ts";
import { readBody, withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };
// The files default to desk's home; tests point them at a temp folder.
// yolo: see GuardRailDeps; unset, it reads the yolo section of permissionsFile.
// peerCheckOff: desk's start-up test of the sign-in peer check failed (A1-13).
export type GuardRailRouteDeps = { guard: Guard; permissionsFile?: string; settingsFile?: string; yolo?: () => YoloSwitches; peerCheckOff?: boolean };

const restoreBody = z.object({ stamp: z.string().min(1).max(100) });
// Fields of the yolo section; null puts a field back to desk's default. The
// values are checked against the section's own schema, not a copy of it.
const yoloBody = z.record(z.string(), z.unknown());

export function createGuardRailRoutes(deps: GuardRailRouteDeps) {
  const permissionsFile = deps.permissionsFile ?? join(config.home, "permissions.json");

  const yolo = deps.yolo ?? (() => loadYoloSetting(permissionsFile));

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

  // The rows, the version stamps and YOLO's seven fields: never alwaysAsk or
  // any other text from the file, which the owner may fill with anything.
  function getState(): Response {
    const settingsFile = deps.settingsFile ?? join(config.home, "settings.json");
    const rails = guardRailState({ permissionsFile, settingsFile, yolo, peerCheckOff: deps.peerCheckOff });
    return Response.json({ rails, versions: listPermissionVersions(permissionsFile), yolo: yoloFields() });
  }

  async function putYolo(req: Request): Promise<Response> {
    const body = await readBody(req, yoloBody);
    if (typeof body === "string") return new Response(body, { status: 400 });
    const entries = Object.entries(body);
    const checked = yoloSection.safeParse(Object.fromEntries(entries.filter(([, value]) => value !== null)));
    if (!checked.success) return new Response(z.prettifyError(checked.error), { status: 400 });
    const reset = entries.filter(([, value]) => value === null).map(([name]) => name);
    // A null skips the check above, so a misspelt key would answer 200 and change nothing.
    const unknownReset = reset.filter((name) => !Object.keys(yoloSection.shape).includes(name));
    if (unknownReset.length > 0) return new Response(`Unrecognized key: ${unknownReset.join(", ")}`, { status: 400 });
    try {
      writePermissions(permissionsFile, (owner) => {
        const section = { ...(owner.yolo as object | undefined), ...checked.data } as Record<string, unknown>;
        for (const name of reset) delete section[name];
        return { ...owner, yolo: section };
      });
    } catch (err) {
      return new Response(err instanceof Error ? err.message : String(err), { status: 409 });
    }
    return getState();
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
    "/api/guard-rails/yolo": { PUT: guarded(putYolo) },
  };
}
