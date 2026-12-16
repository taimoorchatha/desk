// REST routes for Bun.serve({ routes }). Every handler passes the guard before
// it touches anything, and every appended event is also published on the bus.
import type { Database } from "bun:sqlite";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { Bus } from "../bus.ts";
import { config } from "../config.ts";
import { threadSettings } from "../loop/request.ts";
import { workspaceProblem } from "../sandbox/index.ts";
import { effortFor } from "../settings/file.ts";
import { appendEvent, eventsAfter, listThreads, threadEvents } from "../store/events.ts";
import { redact, redactableTypes } from "../store/redact.ts";
import { expandHome, swappedFolder } from "../tools/paths.ts";
import { builtinTools, toApiTools } from "../tools/registry.ts";
import type { Effort, EventData, ModelInfo, ServerFrame, StoredEvent } from "../types.ts";
import { createEnvFileRoutes } from "./env-files.ts";
import type { Guard } from "./guard.ts";
import { createSettingsRoutes, newThreadDefaults } from "./settings.ts";

// The reply loop's interface, as src/loop/reply.ts implements it.
export type Replies = {
  start(thread: string): void;
  stop(thread: string): Promise<boolean>;
  answer(thread: string, askId: string, decision: "allow_once" | "allow_always" | "deny"): "answered" | "unknown" | "closed" | "once";
  isRunning(thread: string): boolean;
  hold(thread: string): boolean;
  release(thread: string): void;
  untilReleased(thread: string): Promise<void>;
  snapshots(): ServerFrame[];
};

// Checkpoints as src/checkpoints/git.ts implements them.
export type Checkpoints = {
  snapshot(workspace: string): Promise<string>;
  changedSince(workspace: string, commit: string): Promise<string[]>;
  restore(workspace: string, commit: string): Promise<string[]>;
};

export type HttpDeps = {
  db: Database;
  node: string;
  clock: { tick(): string };
  bus: Bus;
  replies: Replies;
  checkpoints: Checkpoints;
  guard: Guard;
  models: () => Promise<ModelInfo[]>;
  // The built-in defaults; ~/.desk/settings.json overrides them (src/http/settings.ts).
  defaults: { title: string; model: string; effort: Effort; system: string; workspace: string };
  // Where that file is; unset means $DESK_HOME/settings.json.
  settingsFile?: string;
};

const LOG_LIMIT = 500;
// As long as a title the peers seam shows (TITLE_LENGTH in src/peers/seam.ts).
const AUTO_TITLE_LENGTH = 80;
// A bare new thread waits this long for the model list, then keeps the
// default; the real list goes over the network, like chooseLlm's at start-up.
const MODEL_LIST_WAIT_MS = 1500;

const effortLevel = z.enum(["low", "medium", "high", "xhigh", "max"]);

const newThreadBody = z.object({
  title: z.string().min(1).max(200).optional(),
  model: z.string().min(1).optional(),
  effort: effortLevel.optional(),
  workspace: z.string().min(1).optional(),
});

const settingsBody = z.object({
  model: z.string().min(1).max(200).optional(),
  effort: effortLevel.optional(),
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

const answerBody = z.object({
  decision: z.enum(["allow_once", "allow_always", "deny"]),
});

// `files` is the list the owner confirmed, which must still be what changes.
const rewindBody = z.object({
  checkpointEventId: z.string().min(1),
  files: z.array(z.string()),
});

function sameFiles(a: string[], b: string[]): boolean {
  return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
}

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

// A checkpoint's folder may have been moved, removed or swapped for a link
// since; git run through a link would diff or restore wherever it points.
function unsafeCheckpointFolder(folder: string): Response | undefined {
  if (swappedFolder(folder)) {
    const reason = `${folder} was moved, removed or replaced by a link since this checkpoint, so desk won't restore into it.`;
    return new Response(reason, { status: 409 });
  }
  const problem = workspaceProblem(folder);
  if (problem) return new Response(problem, { status: 409 });
  return undefined;
}

// On every guarded response, refusals included: the browser never sniffs a
// tool's output into HTML, never caches a thread, and never shows one framed.
export function withSecurityHeaders(res: Response): Response {
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("Cache-Control", "no-store");
  res.headers.set("X-Frame-Options", "DENY");
  return res;
}

// Parses a JSON body against a schema; a string result is the 400 message.
export async function readBody<T>(req: Request, schema: z.ZodType<T>): Promise<T | string> {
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
  const threadTitle = db.query<{ title: string }, [string]>("SELECT title FROM threads WHERE id = ?");
  const ownerMessage = db.query<{ found: number }, [string]>(
    "SELECT 1 AS found FROM events WHERE type = 'msg.user' AND thread = ? AND json_extract(raw, '$.data.from') IS NULL LIMIT 1",
  );

  // A thread still under the default title takes one from the owner's first
  // message: the built-in default or the settings' one. Only the one threads
  // row and the small settings file are read unless the title is a default.
  function autoTitle(thread: string, text: string): EventData["thread.renamed"] | undefined {
    const current = threadTitle.get(thread)?.title;
    const isUntitled = current === deps.defaults.title || current === newThreadDefaults(deps).title;
    if (!isUntitled || ownerMessage.get(thread)) return undefined;
    const firstLine = text.trim().split("\n")[0]!;
    const title = firstLine.trim().slice(0, AUTO_TITLE_LENGTH);
    if (!title) return undefined;
    return { title, auto: true };
  }

  // The message and its clientId commit together, so a retry always finds the
  // first copy. A title goes just before the message, which stays the newest event.
  const storeMessage = db.transaction((thread: string, data: EventData["msg.user"]) => {
    const stored: StoredEvent[] = [];
    const rename = autoTitle(thread, data.text);
    if (rename) stored.push(appendEvent(db, deps.node, deps.clock, { thread, type: "thread.renamed", data: rename }));
    const event = appendEvent(db, deps.node, deps.clock, { thread, type: "msg.user", data });
    rememberClientId.run(thread, data.clientId, event.id);
    stored.push(event);
    return stored;
  });

  const storeRewind = db.transaction((thread: string, restored: EventData["checkpoint.restored"], note: EventData["msg.system"]) => [
    appendEvent(db, deps.node, deps.clock, { thread, type: "checkpoint.restored", data: restored }),
    appendEvent(db, deps.node, deps.clock, { thread, type: "msg.system", data: note }),
  ]);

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

  // The model list, or undefined if listing fails or is slow, so the network
  // never stops or stalls a thread being created.
  async function listedModels(): Promise<ModelInfo[] | undefined> {
    let timer: Timer | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), MODEL_LIST_WAIT_MS);
    });
    try {
      const listed = await Promise.race([deps.models(), timedOut]);
      return listed === "timeout" ? undefined : listed;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  // The default, unless desk can't use it (as on the fake model): then the
  // first listed model. With no list the default stays.
  function usableDefaultModel(model: string, listed: ModelInfo[] | undefined): string {
    const first = listed?.[0];
    const isListed = listed?.some((info) => info.id === model) ?? false;
    if (isListed || !first) return model;
    return first.id;
  }

  // The owner's settings give what the body leaves out.
  async function postThread(req: Request): Promise<Response> {
    const body = await readBody(req, newThreadBody);
    if (typeof body === "string") return badRequest(body);
    const defaults = newThreadDefaults(deps);
    const workspace = workspaceFolder(body.workspace ?? defaults.workspace);
    if (workspace instanceof Response) return workspace;
    // Only a choice the body leaves open waits for the model list.
    const listed = body.model && body.effort ? undefined : await listedModels();
    const model = body.model ?? usableDefaultModel(defaults.model, listed);
    const levels = listed?.find((info) => info.id === model)?.efforts;
    const thread = Bun.randomUUIDv7();
    const data: EventData["thread.created"] = {
      title: body.title ?? defaults.title,
      model,
      effort: body.effort ?? effortFor(defaults, model, levels),
      system: defaults.system,
      workspace,
      // Pinned for the thread's life: changing tools mid-thread would change its history.
      tools: toApiTools(builtinTools),
    };
    append(thread, "thread.created", data);
    // The first snapshot of a big workspace takes minutes. Taken now, in the
    // background, it warms the shadow repo, so the checkpoint before the
    // model's first edit only records what changed since.
    deps.checkpoints.snapshot(workspace).catch((err) => console.error(`desk: no first snapshot of ${workspace}`, err));
    return Response.json({ id: thread });
  }

  async function postMessage(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, newMessageBody);
    if (typeof body === "string") return badRequest(body);
    // During a rewind the message waits, so it is stored after the rewind's note.
    await deps.replies.untilReleased(thread);

    // A client retrying after a dropped response must not post the message twice.
    const earlier = findByClientId.get(thread, body.clientId);
    if (earlier) return Response.json({ eventId: earlier.eventId });

    const data: EventData["msg.user"] = { text: body.text, clientId: body.clientId };
    if (body.delivery) data.delivery = body.delivery;
    const events = storeMessage.immediate(thread, data);
    for (const event of events) deps.bus.publish({ type: "event", event });
    deps.replies.start(thread);
    return Response.json({ eventId: events.at(-1)!.id });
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

  // The model or effort for the thread's next replies. Only while idle, so a
  // change never lands inside a reply, and the request builder can place it
  // after everything already sent. Choosing what's already set changes nothing.
  async function postSettings(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, settingsBody);
    if (typeof body === "string") return badRequest(body);
    if (deps.replies.isRunning(thread)) return new Response("Wait for the reply to end before changing its model or effort", { status: 409 });

    const now = threadSettings(threadEvents(db, thread));
    const changesModel = body.model !== undefined && body.model !== now.model;
    const changesEffort = body.effort !== undefined && body.effort !== now.effort;
    if (changesModel) append(thread, "thread.model_changed", { model: body.model });
    if (changesEffort) append(thread, "thread.effort_changed", { effort: body.effort });
    return Response.json({ ok: true });
  }

  // The owner's answer to a call that waits for permission.
  async function postAnswer(req: Request & { params: { id: string; askId: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, answerBody);
    if (typeof body === "string") return badRequest(body);
    const result = deps.replies.answer(thread, req.params.askId, body.decision);
    if (result === "unknown") return new Response("No such permission request in this thread", { status: 404 });
    if (result === "closed") return new Response("Already answered, or its call has ended", { status: 409 });
    if (result === "once") return new Response("This can only be allowed once", { status: 409 });
    return Response.json({ ok: true });
  }

  // A point this thread's files can be rewound to, with its workspace: a
  // checkpoint before a step, or the files as they were just before a rewind,
  // so that rewind can itself be undone.
  function findCheckpoint(thread: string, eventId: string) {
    const events = threadEvents(db, thread);
    const point = events.find((event) => event.id === eventId);
    const created = events.find((event) => event.type === "thread.created");
    const workspace = (created?.data as EventData["thread.created"] | undefined)?.workspace;
    if (!workspace) return undefined;
    if (point?.type === "checkpoint.created") {
      const { commit, step } = point.data as EventData["checkpoint.created"];
      return { workspace, commit, label: `to before step ${step}` };
    }
    if (point?.type === "checkpoint.restored") {
      const { commitBefore } = point.data as EventData["checkpoint.restored"];
      return { workspace, commit: commitBefore, label: "back to before an earlier rewind" };
    }
    return undefined;
  }

  async function getChanges(req: Request & { params: { id: string; eventId: string } }): Promise<Response> {
    const checkpoint = findCheckpoint(req.params.id, req.params.eventId);
    if (!checkpoint) return new Response("No such checkpoint in this thread", { status: 404 });
    const unsafe = unsafeCheckpointFolder(checkpoint.workspace);
    if (unsafe) return unsafe;
    return Response.json({ files: await deps.checkpoints.changedSince(checkpoint.workspace, checkpoint.commit) });
  }

  // Only while idle, and the thread is held until the note is stored, so no
  // tool changes files as they are restored and no reply misses the note.
  async function postRewind(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, rewindBody);
    if (typeof body === "string") return badRequest(body);
    const checkpoint = findCheckpoint(thread, body.checkpointEventId);
    if (!checkpoint) return new Response("No such checkpoint in this thread", { status: 404 });
    const unsafe = unsafeCheckpointFolder(checkpoint.workspace);
    if (unsafe) return unsafe;
    if (!deps.replies.hold(thread)) return new Response("Stop the reply before rewinding", { status: 409 });
    try {
      // A file that changed after the owner's confirm would be restored unseen,
      // so they are shown the list as it is now instead.
      const changed = await deps.checkpoints.changedSince(checkpoint.workspace, checkpoint.commit);
      if (!sameFiles(changed, body.files)) return Response.json({ files: changed }, { status: 412 });
      return await rewind(thread, body.checkpointEventId, checkpoint);
    } finally {
      deps.replies.release(thread);
    }
  }

  // The files as they are now are recorded first, so the rewind loses nothing:
  // not the last step's writes, which no checkpoint holds, nor the owner's
  // own edits. The note and the file list are stored together; the request
  // builder places them after the next user message.
  async function rewind(thread: string, checkpointEventId: string, checkpoint: { workspace: string; commit: string; label: string }) {
    let files: string[];
    let commitBefore: string;
    try {
      commitBefore = await deps.checkpoints.snapshot(checkpoint.workspace);
      files = await deps.checkpoints.restore(checkpoint.workspace, checkpoint.commit);
    } catch (err) {
      // Either way no file has changed: snapshot only records, and restore
      // refuses as a whole, before changing anything, when files are in its way.
      return new Response(err instanceof Error ? err.message : String(err), { status: 409 });
    }
    const restored = files.length === 1 ? "1 file was restored" : `${files.length} files were restored`;
    const text = `The owner rewound workspace files ${checkpoint.label}; ${restored}. Re-read files before editing them.`;
    const events = storeRewind.immediate(thread, { checkpointEventId, files, commitBefore }, { text });
    for (const event of events) deps.bus.publish({ type: "event", event });
    return Response.json({ files });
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
    return async (req: R, server: { upgrade?: unknown }) => withSecurityHeaders(guard.check(req, server) ?? (await handler(req)));
  }

  return {
    ...createEnvFileRoutes({ guard, permissionsFile: join(config.home, "permissions.json") }),
    "/setup": { GET: guarded(setup) },
    "/api/threads": { GET: guarded(getThreads), POST: guarded(postThread) },
    "/api/threads/:id/messages": { POST: guarded(postMessage) },
    "/api/threads/:id/stop": { POST: guarded(postStop) },
    "/api/threads/:id/redact": { POST: guarded(postRedact) },
    "/api/threads/:id/settings": { POST: guarded(postSettings) },
    "/api/threads/:id/permissions/:askId": { POST: guarded(postAnswer) },
    "/api/threads/:id/checkpoints/:eventId/changes": { GET: guarded(getChanges) },
    "/api/threads/:id/rewind": { POST: guarded(postRewind) },
    "/api/log": { GET: guarded(getLog) },
    "/api/models": { GET: guarded(getModels) },
    ...createSettingsRoutes(deps),
  };
}
