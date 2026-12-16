// The owner's switches for chats talking to chats: mute a chat, so it takes
// no messages; remove a pair, so its sender asks again; or release a file
// the chat claimed, so another chat may write it anyway. Only this route
// writes them, never a tool.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import type { Bus } from "../bus.ts";
import { loadPeerSetting, loadRules } from "../permissions/rules.ts";
import { appendEvent, eventsOfTypes, threadWorkspace } from "../store/events.ts";
import type { AppendInput } from "../types.ts";
import type { Guard } from "./guard.ts";
import { readBody } from "./routes.ts";

type Server = { upgrade?: unknown };
// permissionsFile is the owner's $DESK_HOME/permissions.json.
export type PeerRouteDeps = { db: Database; node: string; clock: { tick(): string }; bus: Bus; guard: Guard; permissionsFile?: string };

const peersBody = z.object({
  mute: z.boolean().optional(),
  unpair: z.string().min(1).max(200).optional(),
  release: z.string().min(1).max(4096).optional(),
});

// "Work requested by another chat", globally or for one workspace's real
// path; "default" drops a workspace's own, so the global one applies.
const settingBody = z.object({ mode: z.enum(["ask", "own_rules", "default"]), workspace: z.string().min(1).optional() });

export function createPeerRoutes(deps: PeerRouteDeps) {
  function getSetting(): Response {
    const file = deps.permissionsFile;
    if (!file) return new Response("Not found", { status: 404 });
    try {
      return Response.json(loadPeerSetting(file));
    } catch (err) {
      return new Response(`Fix ${file} first: ${err instanceof Error ? err.message : String(err)}`, { status: 409 });
    }
  }

  // The owner's answer in Settings is the only way the setting changes; no
  // tool can write the file. The rest of the file is kept as it was.
  async function putSetting(req: Request): Promise<Response> {
    const file = deps.permissionsFile;
    if (!file) return new Response("Not found", { status: 404 });
    const body = await readBody(req, settingBody);
    if (typeof body === "string") return new Response(body, { status: 400 });
    if (body.mode === "default" && !body.workspace) return new Response("Only a workspace's setting can go back to the default", { status: 400 });
    let owner: { rules?: unknown[]; peers?: { mode?: string; workspaces?: Record<string, string> } } = {};
    try {
      loadRules(file);
      if (existsSync(file)) owner = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      return new Response(`Fix ${file} first: ${err instanceof Error ? err.message : String(err)}`, { status: 409 });
    }
    const peers = owner.peers ?? {};
    if (body.workspace) {
      const workspaces = { ...peers.workspaces };
      if (body.mode === "default") delete workspaces[body.workspace];
      else workspaces[body.workspace] = body.mode;
      peers.workspaces = workspaces;
    } else {
      peers.mode = body.mode;
    }
    // A new file gets an empty rules list, which the rules file requires.
    const rules = owner.rules ?? [];
    writeFileSync(file, `${JSON.stringify({ ...owner, rules, peers }, null, 2)}\n`, { mode: 0o600 });
    return Response.json({ ok: true });
  }

  async function postPeers(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    const created = eventsOfTypes(deps.db, ["thread.created"], thread)[0];
    if (!created) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, peersBody);
    if (typeof body === "string") return new Response(body, { status: 400 });
    const writes: AppendInput[] = [];
    if (body.mute !== undefined) writes.push({ thread, type: "peers.muted", data: { on: body.mute } });
    if (body.unpair !== undefined) writes.push({ thread, type: "peer.unpaired", data: { target: body.unpair } });
    // Claims are per folder: the one to release is in the folder the chat works in now.
    const workspace = threadWorkspace(deps.db, thread) ?? "";
    if (body.release !== undefined) writes.push({ thread, type: "file.released", data: { path: body.release, thread, workspace } });
    for (const input of writes) deps.bus.publish({ type: "event", event: appendEvent(deps.db, deps.node, deps.clock, input) });
    return Response.json({ ok: true });
  }

  return {
    "/api/threads/:id/peers": {
      POST: (req: Request & { params: { id: string } }, server: Server) => deps.guard.check(req, server) ?? postPeers(req),
    },
    "/api/settings/peers": {
      GET: (req: Request, server: Server) => deps.guard.check(req, server) ?? getSetting(),
      PUT: (req: Request, server: Server) => deps.guard.check(req, server) ?? putSetting(req),
    },
  };
}
