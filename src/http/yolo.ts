// The owner's YOLO switch: what the picker may offer, and turning a chat's
// YOLO on or off (docs/spec/yolo.md, "The route"). These guarded routes, and
// the owner's yolo.newChats when the owner's own routes start a chat, are the
// only writers of `by: "owner"`, so only a signed-in browser on desk's own
// origin turns YOLO on: no tool, command, peer or model has a way to call them.
import { join } from "node:path";
import { z } from "zod";
import { agentName } from "../agents/names.ts";
import { config } from "../config.ts";
import { devCheckoutProblem, inDevCheckout, loadYoloSetting, type YoloSetting } from "../permissions/rules.ts";
import { sandboxStatus } from "../sandbox/index.ts";
import { appendEvent, eventsOfTypes, threadMode, threadWorkspace } from "../store/events.ts";
import type { EventData, PermMode, PermState } from "../types.ts";
import { badRequest, type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };
type ThreadRequest = Request & { params: { id: string } };

const MODES = ["default", "yolo", "yolo_network"] as const;
// `from` is the mode the page showed. Desk turns YOLO off on its own (cap,
// disk, closed, moved), and a page that missed that would otherwise turn it
// back on from default, with a fresh cap, when the owner meant to tighten it.
const modeBody = z
  .object({ mode: z.enum(MODES), pinned: z.boolean().optional(), from: z.enum(MODES).optional() })
  .refine((body) => body.mode === "default" || body.from !== undefined, "`from` is required unless mode is default");

const NO_WORKSPACE = "This thread was made before desk had workspaces. Start a new thread.";
const MODEL_STARTED = "A chat another chat's model started asks as usual; YOLO isn't available here. Turn YOLO on in a chat you started.";

function conflict(text: string): Response {
  return new Response(text, { status: 409 });
}

// Why no chat can be put in YOLO now, if none can. Without a sandbox nothing
// keeps an unwatched chat's commands inside its folder.
function unavailable(setting: YoloSetting): string | undefined {
  const status = sandboxStatus();
  const isSandboxed = "kind" in status && status.kind !== null;
  if (!isSandboxed) return "YOLO needs the sandbox";
  if (!setting.available) return "turned off in permissions.json";
  return undefined;
}

// Why this chat's folder can't have YOLO, if it can't.
function folderProblem(workspace: string | undefined, isDevCheckoutAllowed: boolean): string | undefined {
  if (!workspace) return NO_WORKSPACE;
  return devCheckoutProblem(workspace, isDevCheckoutAllowed);
}

// The event a chat the owner just started begins with, when the owner's
// yolo.newChats says so and YOLO + network may run in its folder; otherwise
// none. A chat with no tools, such as a summary chat, has nothing to allow.
export function newChatYolo(deps: Pick<HttpDeps, "yoloSetting">, created: EventData["thread.created"]): EventData["perm.mode_changed"] | undefined {
  let setting: YoloSetting;
  try {
    setting = deps.yoloSetting?.() ?? loadYoloSetting(join(config.home, "permissions.json"));
  } catch {
    return undefined; // a broken file allows nothing
  }
  const onAgent = agentName(created.provider) !== undefined;
  const hasTools = onAgent || (created.tools ?? []).length > 0;
  if (!setting.newChats || !setting.network || !hasTools) return undefined;
  if (unavailable(setting) || folderProblem(created.workspace, setting.inDevCheckout)) return undefined;
  const data: EventData["perm.mode_changed"] = { mode: "yolo_network", by: "owner", pinned: true };
  if (onAgent) data.capTurns = setting.capTurns;
  else data.capTokens = setting.capTokens;
  return data;
}

export function createYoloRoutes(deps: HttpDeps) {
  const { db } = deps;
  const findThread = db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE id = ?");
  // A branch is started where its chat was, so the link is read from the chat's row.
  const startedBy = db.query<{ by: string | null }, [string]>("SELECT parent_by AS by FROM threads WHERE id = (SELECT chat FROM threads WHERE id = ?)");
  // Read per request, so an edit to permissions.json applies at once.
  const yoloSetting = deps.yoloSetting ?? (() => loadYoloSetting(join(config.home, "permissions.json")));

  // A broken file offers no YOLO: loading it throws rather than drop a row.
  function readSetting(): YoloSetting | string {
    try {
      return yoloSetting();
    } catch (err) {
      return `Fix permissions.json first: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  function getYolo(): Response {
    const setting = readSetting();
    if (typeof setting === "string") return Response.json({ available: false, reason: setting });
    const reason = unavailable(setting);
    const { network, capTokens, capTurns, offAfterClosedMinutes, riskCheck } = setting;
    return Response.json({ available: reason === undefined, reason, network, capTokens, capTurns, offAfterClosedMinutes, riskCheck });
  }

  // A chat a model (or a workflow) started runs in default mode only, its
  // branches too: no model decides an unwatched chat should stop asking
  // (docs/spec/child-chats.md, decision 6). A chat the owner started under
  // it has its own picker.
  function isModelStarted(thread: string): boolean {
    const by = startedBy.get(thread)?.by;
    return by === "model" || by === "workflow";
  }

  // An agent reports no tokens, so its chat's cap counts turns (docs/spec/acp.md, decision 4).
  function isAgentChat(thread: string): boolean {
    const created = eventsOfTypes(db, ["thread.created"], thread)[0]?.data as EventData["thread.created"] | undefined;
    return agentName(created?.provider) !== undefined;
  }

  function getThreadYolo(req: ThreadRequest): Response {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    if (isModelStarted(thread)) return Response.json({ reason: MODEL_STARTED });
    const workspace = threadWorkspace(db, thread);
    // A file desk can't read allows nothing, as for every other switch.
    const setting = readSetting();
    const isAllowed = typeof setting !== "string" && setting.inDevCheckout;
    // The badge turns red while YOLO runs in the source desk is running.
    const isInOwnSource = isAllowed && workspace !== undefined && inDevCheckout(workspace);
    return Response.json({ reason: folderProblem(workspace, isAllowed), inOwnSource: isInOwnSource || undefined });
  }

  // Why the owner can't turn this chat to `mode`, if they can't.
  function turnOnProblem(setting: YoloSetting, thread: string, mode: PermMode): string | undefined {
    if (isModelStarted(thread)) return MODEL_STARTED;
    const reason = unavailable(setting);
    if (reason) return reason;
    if (mode === "yolo_network" && !setting.network) return "YOLO + network is turned off in permissions.json";
    return folderProblem(threadWorkspace(db, thread), setting.inDevCheckout);
  }

  // As with the pickers, choosing what's already set appends nothing.
  function change(thread: string, now: PermState, data: EventData["perm.mode_changed"]): Response {
    const pinned = data.pinned === true;
    const answer = { mode: data.mode, pinned };
    const isUnchanged = now.mode === data.mode && now.pinned === pinned;
    if (isUnchanged) return Response.json({ ...answer, changed: false });
    const event = appendEvent(db, deps.node, deps.clock, { thread, type: "perm.mode_changed", data });
    deps.bus.publish({ type: "event", event });
    return Response.json({ ...answer, changed: true });
  }

  // Not held while a reply runs, either way: YOLO never enters the request,
  // and turning it off must work mid-reply. asks.ts reads the mode per call,
  // so the change applies from the next one. Turning off never fails.
  async function postThreadYolo(req: ThreadRequest): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, modeBody);
    if (typeof body === "string") return badRequest(body);
    const now = threadMode(db, thread);
    if (body.mode === "default") return change(thread, now, { mode: "default", by: "owner" });
    if (body.from !== now.mode) return conflict("YOLO changed in this chat meanwhile; check it and try again.");

    const setting = readSetting();
    if (typeof setting === "string") return conflict(setting);
    const problem = turnOnProblem(setting, thread, body.mode);
    if (problem) return conflict(problem);
    const data: EventData["perm.mode_changed"] = { mode: body.mode, by: "owner" };
    // Switching between the YOLO modes keeps the pin unless the body says.
    if (body.pinned ?? now.pinned) data.pinned = true;
    // A new session's cap is the setting's now; a later edit changes the next session.
    if (now.mode === "default" && isAgentChat(thread)) data.capTurns = setting.capTurns;
    else if (now.mode === "default") data.capTokens = setting.capTokens;
    return change(thread, now, data);
  }

  const guarded = <R extends Request>(handler: (req: R) => Response | Promise<Response>) => async (req: R, server: Server) =>
    withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  return {
    "/api/yolo": { GET: guarded(getYolo) },
    "/api/threads/:id/yolo": { GET: guarded(getThreadYolo), POST: guarded(postThreadYolo) },
  };
}
