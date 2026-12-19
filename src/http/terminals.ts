// The terminal's routes and its socket (docs/spec/terminal.md, decisions 3
// and 5, owner-approved 2026-12-18). The terminal runs the owner's shell
// outside the sandbox, so this is the one door to it: every route and the
// upgrade pass guard.check (Host, Origin, the cookie and the page token),
// then the switch in permissions.json. No tool, chat or peer reaches here.
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { z } from "zod";
import { config } from "../config.ts";
import { loadTerminalSetting, terminalRefusal } from "../permissions/terminal.ts";
import { createTerminals, type TerminalsOptions } from "../terminal/sessions.ts";
import type { Guard } from "./guard.ts";
import { readBody, withSecurityHeaders } from "./routes.ts";

// kind tells this socket from the live one, since Bun has one handler per server.
export type TerminalSocketData = { kind: "terminal"; id: string; session: string; expiresAt: number };

// The files default to desk's home and isDev to dev mode; tests pass their
// own, and argv, start, after and log as TerminalsOptions describes.
export type TerminalRouteDeps = Omit<TerminalsOptions, "setting"> & {
  guard: Guard;
  defaults: { workspace: string };
  permissionsFile?: string;
  isDev?: boolean;
};

type IdRequest = Request & { params: { id: string } };

const FRAME_BYTES = 64 << 10;
// The page's text frames are a resize or an ack, a few dozen bytes each.
const TEXT_FRAME_BYTES = 1024;
const POLICY_VIOLATION = 1008;
const TOO_BIG = 1009;
const SIGNED_OUT = 4401;
const NO_SUCH_TERMINAL = 4404;
// How often the switch is read while any terminal is open.
const SWITCH_CHECK_MS = 1000;

const size = { cols: z.number().int().min(2).max(1000), rows: z.number().int().min(1).max(500) };
const createBody = z.object({ folder: z.string().min(1).max(4096).optional(), ...size });
const pageFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("resize"), ...size }),
  z.object({ type: z.literal("ack"), bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }),
]);

function parseFrame(text: string) {
  try {
    const result = pageFrame.safeParse(JSON.parse(text));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

// Any absolute path to a folder that exists, as in any terminal app: no
// workspace rule, since the owner may want a shell in ~ or /.
function realFolder(folder: string): string | undefined {
  if (!isAbsolute(folder)) return undefined;
  try {
    const real = realpathSync(folder);
    return statSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

// Golden paths run the fake shell instead of the owner's (decision 11), and
// only under `bun run dev`, which sets DESK_DEV; an installed desk ignores it.
// The script is resolved against desk's own folder, because the fake runs in
// the terminal's, and the golden paths give it relative to the repo.
export function fakeShell(): TerminalsOptions["argv"] {
  const script = process.env.DESK_TERMINAL_FAKE;
  if (!config.dev || !script) return undefined;
  return () => [process.execPath, resolve(script)];
}

export function createTerminalRoutes(deps: TerminalRouteDeps) {
  const permissionsFile = deps.permissionsFile ?? join(config.home, "permissions.json");
  const after = deps.after ?? ((ms: number, run: () => void) => void setTimeout(run, ms));
  const setting = () => loadTerminalSetting(permissionsFile).setting;
  const terminals = createTerminals({ setting, argv: deps.argv ?? fakeShell(), start: deps.start, after, log: deps.log });
  const openSockets = new Set<ServerWebSocket<TerminalSocketData>>();

  const switchRefusal = () => terminalRefusal(permissionsFile, deps.isDev);
  const exists = (id: string) => terminals.list().some((terminal) => terminal.id === id);

  // A single sign-out closes only that session's sockets: its terminals keep
  // running for the owner's other browsers. "Everywhere" ends every terminal.
  deps.guard.onSessionsEnded((hashes, everywhere) => {
    const ended = [...openSockets].filter((ws) => hashes.includes(ws.data.session));
    for (const ws of ended) ws.close(SIGNED_OUT, "Signed out");
    if (everywhere) terminals.endAll();
  });

  // Switching off in Settings, restoring a version that had it off, or a
  // hand edit all end every terminal within a second. A file that doesn't
  // parse opens no new terminal but ends none: a typo mid-edit, perhaps made
  // in one of these terminals, shouldn't kill the owner's running programs.
  let watching = false;
  function watchSwitch(): void {
    if (watching) return;
    watching = true;
    after(SWITCH_CHECK_MS, () => {
      watching = false;
      const isReadable = loadTerminalSetting(permissionsFile).problem === undefined;
      if (isReadable && switchRefusal()) terminals.endAll();
      if (terminals.list().length > 0) watchSwitch();
    });
  }

  async function postTerminal(req: Request): Promise<Response> {
    const body = await readBody(req, createBody);
    if (typeof body === "string") return new Response(body, { status: 400 });
    const asked = body.folder ?? deps.defaults.workspace;
    const folder = realFolder(asked);
    if (!folder) return new Response(`${asked} is not a folder`, { status: 400 });
    let created: ReturnType<typeof terminals.create>;
    try {
      created = terminals.create(folder, body.cols, body.rows);
    } catch (err) {
      // The owner's terminal.shell isn't a usable shell, or it couldn't start.
      return new Response(err instanceof Error ? err.message : String(err), { status: 409 });
    }
    if ("refused" in created) return new Response(created.refused, { status: 429 });
    watchSwitch();
    return Response.json(created);
  }

  function deleteTerminal(req: IdRequest): Response {
    if (!terminals.close(req.params.id)) return new Response("No such terminal", { status: 404 });
    return Response.json({ ok: true });
  }

  function guarded<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return async (req: R, server: { upgrade?: unknown }) => {
      const refused = deps.guard.check(req, server);
      if (refused) return withSecurityHeaders(refused);
      const off = switchRefusal();
      if (off) return withSecurityHeaders(new Response(off, { status: 403 }));
      return withSecurityHeaders(await handler(req));
    };
  }

  // As live.ts does: Bun upgrades only what a handler hands it, so the guard,
  // then the switch, then the id are checked first.
  function upgrade(req: IdRequest, server: Server<TerminalSocketData>): Response | undefined {
    const refused = deps.guard.check(req, server);
    if (refused) return withSecurityHeaders(refused);
    const off = switchRefusal();
    if (off) return withSecurityHeaders(new Response(off, { status: 403 }));
    const id = req.params.id;
    if (!exists(id)) return withSecurityHeaders(new Response("No such terminal", { status: 404 }));
    const session = deps.guard.sessionOf(req);
    if (!session) return withSecurityHeaders(new Response("Unauthorized", { status: 401 }));
    const data: TerminalSocketData = { kind: "terminal", id, session: session.hash, expiresAt: session.expiresAt };
    if (!server.upgrade(req, { data })) return withSecurityHeaders(new Response("Expected a WebSocket upgrade", { status: 400 }));
    return undefined;
  }

  const websocket: WebSocketHandler<TerminalSocketData> = {
    // A sign-out between the upgrade and now found no socket to close, so the
    // session is looked up once more; so is the terminal, which may have ended.
    open(ws) {
      if (!deps.guard.hasSession(ws.data.session)) return ws.close(SIGNED_OUT, "Signed out");
      openSockets.add(ws);
      if (!terminals.attach(ws.data.id, ws)) ws.close(NO_SUCH_TERMINAL, "No such terminal");
    },
    // Binary frames are keys for the PTY; text frames are a resize or an ack.
    // Anything else closes the socket, so a broken page can't half-work.
    message(ws, message) {
      const id = ws.data.id;
      if (typeof message !== "string") {
        if (message.length > FRAME_BYTES) return ws.close(TOO_BIG, "Frame over 64 KB");
        return terminals.input(id, ws, message);
      }
      if (message.length > TEXT_FRAME_BYTES) return ws.close(TOO_BIG, "Frame too big");
      const frame = parseFrame(message);
      if (!frame) return ws.close(POLICY_VIOLATION, "Unknown frame");
      if (frame.type === "resize") return terminals.resize(id, ws, frame.cols, frame.rows);
      terminals.ack(id, ws, frame.bytes);
    },
    drain(ws) {
      terminals.drained(ws.data.id, ws);
    },
    // The terminal keeps running; a reload reattaches and resyncs.
    close(ws) {
      openSockets.delete(ws);
      terminals.detach(ws.data.id, ws);
    },
  };

  const routes = {
    "/api/terminals": { GET: guarded(() => Response.json(terminals.list())), POST: guarded(postTerminal) },
    "/api/terminals/:id": { DELETE: guarded(deleteTerminal) },
    "/api/terminals/:id/socket": upgrade,
  };
  return { routes, websocket };
}
