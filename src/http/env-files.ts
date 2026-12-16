// The owner's readEnvFiles switch for each workspace, kept in permissions.json.
// Only this guarded route writes it: no tool or command can reach the file,
// which lives in DESK_HOME, hidden from commands and outside every workspace.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { loadEnvFileSwitches, loadRules } from "../permissions/rules.ts";
import type { Guard } from "./guard.ts";
import { readBody, withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };
export type EnvFileRouteDeps = { guard: Guard; permissionsFile: string };

// workspace is the real path a thread's workspace has in thread.created.
const switchBody = z.object({ workspace: z.string().min(1).max(4096), on: z.boolean() });

export function createEnvFileRoutes(deps: EnvFileRouteDeps) {
  const file = deps.permissionsFile;
  const broken = (err: unknown) => new Response(`Fix ${file} first: ${err instanceof Error ? err.message : String(err)}`, { status: 409 });

  function getSwitches(): Response {
    try {
      return Response.json(loadEnvFileSwitches(file));
    } catch (err) {
      return broken(err);
    }
  }

  // The rest of the file is kept as it was. Off removes the workspace's entry.
  async function putSwitch(req: Request): Promise<Response> {
    const body = await readBody(req, switchBody);
    if (typeof body === "string") return new Response(body, { status: 400 });
    let owner: { rules?: unknown[]; readEnvFiles?: Record<string, boolean> } = {};
    try {
      loadRules(file);
      if (existsSync(file)) owner = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      return broken(err);
    }
    const readEnvFiles = { ...owner.readEnvFiles };
    if (body.on) readEnvFiles[body.workspace] = true;
    else delete readEnvFiles[body.workspace];
    // A new file gets an empty rules list, which the rules file requires.
    const rules = owner.rules ?? [];
    writeFileSync(file, `${JSON.stringify({ ...owner, rules, readEnvFiles }, null, 2)}\n`, { mode: 0o600 });
    return Response.json({ ok: true });
  }

  const guarded = (handler: (req: Request) => Response | Promise<Response>) => async (req: Request, server: Server) =>
    withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  return { "/api/settings/env-files": { GET: guarded(getSwitches), PUT: guarded(putSwitch) } };
}
