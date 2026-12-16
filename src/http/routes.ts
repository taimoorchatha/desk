// REST routes for Bun.serve({ routes }). Every handler passes the guard before
// it touches anything, and every appended event is also published on the bus.
import type { Database } from "bun:sqlite";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { Bus } from "../bus.ts";
import { workspaceProblem } from "../sandbox/index.ts";
import { appendEvent, eventsAfter, listThreads, threadEvents } from "../store/events.ts";
import { redact, redactableTypes } from "../store/redact.ts";
import { expandHome } from "../tools/paths.ts";
import { builtinTools, toApiTools } from "../tools/registry.ts";
import type { Effort, EventData, ModelInfo, ServerFrame } from "../types.ts";
import type { Guard } from "./guard.ts";

// The reply loop's interface, as src/loop/reply.ts implements it.
export type Replies = {
  start(thread: string): void;
  stop(thread: string): Promise<boolean>;
  isRunning(thread: string): boolean;
  snapshots(): ServerFrame[];
};

export type HttpDeps = {
  db: Database;
  node: string;
  clock: { tick(): string };
  bus: Bus;
  replies: Replies;
  guard: Guard;
  models: () => Promise<ModelInfo[]>;
  defaults: { title: string; model: string; effort: Effort; system: string; workspace: string };
};

const LOG_LIMIT = 500;

const newThreadBody = z.object({
  title: z.string().min(1).max(200).optional(),
  model: z.string().min(1).optional(),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  workspace: z.string().min(1).optional(),
});

const newMessageBody = z.object({
  text: z.string().min(1),
  clientId: z.string().min(1).max(200),
  delivery: z.enum(["steer", "queue"]).optional(),
});

const redactBody = z.object({
  eventId: z.string().min(1),
  reason: z.string().max(1000),
});

const logQuery = z.object({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(LOG_LIMIT).default(LOG_LIMIT),
});

function badRequest(message: string): Response {
  return new Response(message, { status: 400 });
}

// The folder a thread's tools work in: its real path, or a 400 explaining why not.
function workspaceFolder(input: string): string | Response {
  const expanded = expandHome(input);
  if (!isAbsolute(expanded)) return badRequest(`workspace must be an absolute path, got "${input}"`);
  const isFolder = existsSync(expanded) && statSync(expanded).isDirectory();
  if (!isFolder) return badRequest(`workspace ${expanded} is not an existing folder`);
  const problem = workspaceProblem(expanded);
  if (problem) return badRequest(problem);
  return realpathSync(expanded);
}

// Parses a JSON body against a schema; a string result is the 400 message.
async function readBody<T>(req: Request, schema: z.ZodType<T>): Promise<T | string> {
  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return "Body is not valid JSON";
  }
  const result = schema.safeParse(json);
  if (!result.success) return z.prettifyError(result.error);
  return result.data;
}

export function createRoutes(deps: HttpDeps) {
  const { db, guard } = deps;
  const findThread = db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE id = ?");
  const findByClientId = db.query<{ eventId: string }, [string, string]>(
    "SELECT event_id AS eventId FROM client_ids WHERE thread = ? AND client_id = ?",
  );
  const rememberClientId = db.query("INSERT INTO client_ids (thread, client_id, event_id) VALUES (?, ?, ?)");
  // The message and its clientId commit together, so a retry always finds the first copy.
  const storeMessage = db.transaction((thread: string, data: EventData["msg.user"]) => {
    const event = appendEvent(db, deps.node, deps.clock, { thread, type: "msg.user", data });
    rememberClientId.run(thread, data.clientId, event.id);
    return event;
  });

  function append(thread: string, type: keyof EventData, data: unknown) {
    const event = appendEvent(db, deps.node, deps.clock, { thread, type, data });
    deps.bus.publish({ type: "event", event });
    return event;
  }

  function setup(req: Request): Response {
    const code = new URL(req.url).searchParams.get("code") ?? "";
    const token = guard.redeem(code);
    if (!token) return new Response("Setup code is invalid, expired or already used", { status: 403 });
    return new Response(null, {
      status: 302,
      headers: { location: "/", "set-cookie": guard.sessionCookie(token) },
    });
  }

  function getThreads(): Response {
    const threads = listThreads(db).map((t) => ({ ...t, running: deps.replies.isRunning(t.id) }));
    return Response.json(threads);
  }

  async function postThread(req: Request): Promise<Response> {
    const body = await readBody(req, newThreadBody);
    if (typeof body === "string") return badRequest(body);
    const workspace = workspaceFolder(body.workspace ?? deps.defaults.workspace);
    if (workspace instanceof Response) return workspace;
    const thread = Bun.randomUUIDv7();
    const data: EventData["thread.created"] = {
      title: body.title ?? deps.defaults.title,
      model: body.model ?? deps.defaults.model,
      effort: body.effort ?? deps.defaults.effort,
      system: deps.defaults.system,
      workspace,
      // Pinned for the thread's life: changing tools mid-thread would change its history.
      tools: toApiTools(builtinTools),
    };
    append(thread, "thread.created", data);
    return Response.json({ id: thread });
  }

  async function postMessage(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, newMessageBody);
    if (typeof body === "string") return badRequest(body);

    // A client retrying after a dropped response must not post the message twice.
    const earlier = findByClientId.get(thread, body.clientId);
    if (earlier) return Response.json({ eventId: earlier.eventId });

    const data: EventData["msg.user"] = { text: body.text, clientId: body.clientId };
    if (body.delivery) data.delivery = body.delivery;
    const event = storeMessage.immediate(thread, data);
    deps.bus.publish({ type: "event", event });
    deps.replies.start(thread);
    return Response.json({ eventId: event.id });
  }

  // Answers once the reply has ended, so the client sees its execution.ended first.
  async function postStop(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    return Response.json({ stopped: await deps.replies.stop(thread) });
  }

  // Only while the thread is idle: a reply streaming now was asked with the old
  // text, and stored after the redaction it would keep thinking that may quote it.
  async function postRedact(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, redactBody);
    if (typeof body === "string") return badRequest(body);
    if (deps.replies.isRunning(thread)) return new Response("Stop the reply before redacting", { status: 409 });

    const target = threadEvents(db, thread).find((event) => event.id === body.eventId);
    if (!target) return new Response("No such event in this thread", { status: 404 });
    if (!redactableTypes.includes(target.type)) return badRequest(`a ${target.type} event can't be redacted`);
    const event = redact(db, deps.node, deps.clock, target, body.reason);
    deps.bus.publish({ type: "event", event });
    return Response.json({ ok: true });
  }

  function getLog(req: Request): Response {
    const params = Object.fromEntries(new URL(req.url).searchParams);
    const query = logQuery.safeParse(params);
    if (!query.success) return badRequest(z.prettifyError(query.error));
    const events = eventsAfter(db, query.data.after, query.data.limit);
    const cursor = events.at(-1)?.cursor ?? query.data.after;
    return Response.json({ events, cursor });
  }

  async function getModels(): Promise<Response> {
    return Response.json(await deps.models());
  }

  function guarded<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return (req: R, server: { upgrade?: unknown }) => guard.check(req, server) ?? handler(req);
  }

  return {
    "/setup": { GET: guarded(setup) },
    "/api/threads": { GET: guarded(getThreads), POST: guarded(postThread) },
    "/api/threads/:id/messages": { POST: guarded(postMessage) },
    "/api/threads/:id/stop": { POST: guarded(postStop) },
    "/api/threads/:id/redact": { POST: guarded(postRedact) },
    "/api/log": { GET: guarded(getLog) },
    "/api/models": { GET: guarded(getModels) },
  };
}
