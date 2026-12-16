// Settings → Guard rails, for the browser: every guard rail's state, and the
// saved versions of permissions.json with a way back to each. Owner routes
// behind the guard, like every other. They show and restore; neither can
// loosen a guard rail beyond what a file the owner wrote already says.
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config.ts";
import { listPermissionVersions, restorePermissions } from "../permissions/file.ts";
import { guardRailState, type YoloSwitches } from "../permissions/guard-rails.ts";
import type { Guard } from "./guard.ts";
import { readBody, withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };
// The files default to desk's home; tests point them at a temp folder.
// yolo: see GuardRailDeps.
export type GuardRailRouteDeps = { guard: Guard; permissionsFile?: string; settingsFile?: string; yolo?: () => YoloSwitches };

const restoreBody = z.object({ stamp: z.string().min(1).max(100) });

export function createGuardRailRoutes(deps: GuardRailRouteDeps) {
  const permissionsFile = deps.permissionsFile ?? join(config.home, "permissions.json");

  // Rows and stamps only, never a file's own text: the owner may keep
  // anything in permissions.json, and the page needs none of it.
  function getState(): Response {
    const settingsFile = deps.settingsFile ?? join(config.home, "settings.json");
    const rails = guardRailState({ permissionsFile, settingsFile, yolo: deps.yolo });
    return Response.json({ rails, versions: listPermissionVersions(permissionsFile) });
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
  };
}
