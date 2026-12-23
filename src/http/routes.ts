// REST routes for Bun.serve({ routes }). Every handler passes the guard before
// it touches anything, and every appended event is also published on the bus.
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { z } from "zod";
import { agentChoice, agentOptionRefusal, agentPicks, latestAgentOptions } from "../agents/options.ts";
import { modelFacts, switchNote } from "../awareness/prompt.ts";
import { branchView } from "../branches/view.ts";
import type { Bus } from "../bus.ts";
import { config } from "../config.ts";
import { threadProvider, threadSettings } from "../loop/request.ts";
import type { YoloSetting } from "../permissions/rules.ts";
import { appendEvent, eventsAfter, threadEvents } from "../store/events.ts";
import { descendants } from "../store/lineage.ts";
import type { Metrics } from "../store/metrics.ts";
import { readSettings } from "../settings/file.ts";
import { lastModelFile, writeLastModel } from "../settings/last-model.ts";
import { copiesOf, redact, redactableTypes } from "../store/redact.ts";
import type { Effort, EventData, Llm, ModelInfo, ServerFrame, StoredEvent } from "../types.ts";
import { createBranchRoutes, followUpRefusal, importedRefusal, sharedBy } from "./branches.ts";
import { type BrowserRouteOptions, createBrowserRoutes } from "./browser.ts";
import { createChildrenRoutes } from "./children.ts";
import { createCompactionRoutes } from "./compaction.ts";
import { createDownloadRoutes } from "./downloads.ts";
import { createConnectorRoutes } from "./connectors.ts";
import { createEnvFileRoutes } from "./env-files.ts";
import type { Guard } from "./guard.ts";
import { createGuardRailRoutes } from "./guard-rails.ts";
import { createImportRoutes } from "./imports.ts";
import { createInstructionsRoutes } from "./instructions.ts";
import { createActivityRoutes } from "./activity.ts";
import { createMemoryRoutes } from "./memory.ts";
import { createMetricsRoutes } from "./metrics.ts";
import { createObserveRoutes } from "./observe.ts";
import { createRewindRoutes } from "./rewind.ts";
import { createSearchRoutes } from "./search.ts";
import { createSettingsRoutes, settingsFile } from "./settings.ts";
import { createSkillsRoutes } from "./skills.ts";
import { createSetupRoutes, type SetupDeps } from "./setup.ts";
import { listModelsQuickly, modelRefusal } from "./thread-provider.ts";
import { autoTitle, createThreadRoutes } from "./threads.ts";
import { createUpdateRoutes } from "./update.ts";
import { createWorkspaceRoutes } from "./workspace.ts";
import { createYoloRoutes } from "./yolo.ts";

// The reply loop's interface, as src/loop/reply.ts implements it.
export type Replies = {
  start(thread: string): void;
  wake(thread: string): void; // takes in a message another chat left, if the thread is free
  stop(thread: string): Promise<boolean>;
  answer(thread: string, askId: string, decision: "allow_once" | "allow_always" | "deny"): "answered" | "unknown" | "closed" | "once";
  isRunning(thread: string): boolean;
  hold(thread: string): boolean;
  release(thread: string): void;
  untilReleased(thread: string): Promise<void>;
  snapshots(): ServerFrame[];
  // A chat on an agent: sends the owner's picks to its agent now, if it is between turns.
  configureAgent?(thread: string): Promise<void>;
  // The model connection the loop answers with, for routes that call it
  // themselves, such as /compact (docs/spec/compaction.md, decision 5).
  llm?: Llm;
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
  // Says which program opened a sign-in link, or names why desk can't tell on
  // this machine (setup.ts). Required, so no desk is built that checks nothing.
  checkPeer: SetupDeps["checkPeer"];
  models: () => Promise<ModelInfo[]>;
  // The built-in defaults; ~/.desk/settings.json overrides them (src/http/settings.ts).
  defaults: { title: string; model: string; effort: Effort; system: string; workspace: string };
  // Where that file is; unset means $DESK_HOME/settings.json.
  settingsFile?: string;
  // The owner's yolo section; unset means read from $DESK_HOME/permissions.json.
  yoloSetting?: () => YoloSetting;
  // metrics.db; unset means the page's numbers have nowhere to go, and the route isn't served.
  metrics?: Metrics;
  // The chats' model connection, for /compact; unset means /compact answers 503.
  llm?: Llm;
  // The agent's browser; unset means desk's own sessions and installer (src/http/browser.ts).
  browser?: BrowserRouteOptions;
};

const LOG_LIMIT = 500;

const effortLevel = z.enum(["low", "medium", "high", "xhigh", "max"]);

const settingsBody = z.object({
  model: z.string().min(1).max(200).optional(),
  effort: effortLevel.optional(),
  // A chat on an agent: one of the model or thinking-level choices it offers.
  agentOption: z.object({ configId: z.string().min(1).max(200), value: z.string().min(1).max(200) }).optional(),
});

const newMessageBody = z.object({
  text: z.string().min(1),
  clientId: z.string().min(1).max(200),
  delivery: z.enum(["steer", "queue"]).optional(),
});

// children: also stop every chat running under this one (docs/spec/child-chats.md, decision 9).
const stopBody = z.object({ children: z.literal(true).optional() });

const redactBody = z.object({
  eventId: z.string().min(1),
  reason: z.string().max(1000),
});

const answerBody = z.object({
  decision: z.enum(["allow_once", "allow_always", "deny"]),
});

const logQuery = z.object({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(LOG_LIMIT).default(LOG_LIMIT),
});

export function badRequest(message: string): Response {
  return new Response(message, { status: 400 });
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

  // The message and its clientId commit together, so a retry always finds the
  // first copy. A title goes just before the message, which stays the newest event.
  const storeMessage = db.transaction((thread: string, data: EventData["msg.user"]) => {
    const stored: StoredEvent[] = [];
    const rename = autoTitle(deps, thread, data.text);
    if (rename) stored.push(appendEvent(db, deps.node, deps.clock, { thread, type: "thread.renamed", data: rename }));
    const event = appendEvent(db, deps.node, deps.clock, { thread, type: "msg.user", data });
    rememberClientId.run(thread, data.clientId, event.id);
    stored.push(event);
    return stored;
  });

  function append(thread: string, type: keyof EventData, data: unknown) {
    const event = appendEvent(db, deps.node, deps.clock, { thread, type, data });
    deps.bus.publish({ type: "event", event });
    return event;
  }

  // Held by a rewind, a folder move or /compact, or desk is draining.
  // reply.ts says so only by refusing a hold, so this takes one and gives it
  // straight back, with no await between. Call it after isRunning: a running
  // thread refuses a hold too.
  function isHeld(thread: string): boolean {
    if (!deps.replies.hold(thread)) return true;
    deps.replies.release(thread);
    return false;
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
    // A follow-up to a side question counts toward its chat's limit at once.
    const busy = followUpRefusal(deps, thread);
    if (busy) return new Response(busy, { status: 409 });

    const data: EventData["msg.user"] = { text: body.text, clientId: body.clientId };
    if (body.delivery) data.delivery = body.delivery;
    const events = storeMessage.immediate(thread, data);
    for (const event of events) deps.bus.publish({ type: "event", event });
    deps.replies.start(thread);
    return Response.json({ eventId: events.at(-1)!.id });
  }

  // Answers once the reply has ended, so the client sees its execution.ended first.
  // Only running children are stopped: stop on an idle chat would also
  // withdraw the peer messages it began. This chat is aborted first, with no
  // await before the children are read: a child slow to stop takes up to the
  // grace period, and a chat still running then could start another.
  async function postStop(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, stopBody);
    if (typeof body === "string") return badRequest(body);
    const stopping = deps.replies.stop(thread);
    if (body.children) {
      const running = descendants(db, thread).filter((child) => deps.replies.isRunning(child));
      await Promise.all(running.map((child) => deps.replies.stop(child)));
    }
    return Response.json({ stopped: await stopping });
  }

  // Only while the thread is idle: a reply streaming now was asked with the old
  // text, and stored after the redaction it would keep thinking that may quote it.
  async function postRedact(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, redactBody);
    if (typeof body === "string") return badRequest(body);
    if (deps.replies.isRunning(thread)) return new Response("Stop the reply before redacting", { status: 409 });
    // A summary being written now would keep the text it read.
    if (isHeld(thread)) return new Response("Wait for this chat's compaction or rewind to end before redacting.", { status: 409 });

    const target = threadEvents(db, thread).find((event) => event.id === body.eventId);
    if (!target) return new Response("No such event in this thread", { status: 404 });
    if (!redactableTypes.includes(target.type)) return badRequest(`a ${target.type} event can't be redacted`);
    // A reply streaming in any branch that holds the target was asked with the
    // old text too. No await from here to the write, so none starts between.
    const holders = sharedBy(db, thread, target.id);
    const isRunningElsewhere = holders.some((holder) => deps.replies.isRunning(holder.id));
    if (isRunningElsewhere) return new Response("Stop the replies in this chat's branches before redacting.", { status: 409 });
    const isHeldElsewhere = holders.some((holder) => isHeld(holder.id));
    if (isHeldElsewhere) return new Response("Wait for the compactions or rewinds in this chat's branches to end before redacting.", { status: 409 });
    // Each copy in another chat is redacted too, so a reply there was asked with the old text as well.
    const copies = copiesOf(db, target);
    const copyHolders = copies.flatMap((copy) => sharedBy(db, copy.thread, copy.id));
    const isCopyRunning = copyHolders.some((holder) => deps.replies.isRunning(holder.id));
    if (isCopyRunning) return new Response("Stop the replies in the chats that copied this before redacting.", { status: 409 });
    const isCopyHeld = copyHolders.some((holder) => isHeld(holder.id));
    if (isCopyHeld) return new Response("Wait for the compactions or rewinds in the chats that copied this to end before redacting.", { status: 409 });
    for (const event of redact(db, deps.node, deps.clock, target, body.reason, copies)) deps.bus.publish({ type: "event", event });
    return Response.json({ ok: true });
  }

  // The model or effort for the thread's next replies. Only while idle, so a
  // change never lands inside a reply, and the request builder can place it
  // after everything already sent. Choosing what's already set changes nothing.
  async function postSettings(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const imported = importedRefusal(deps, thread);
    if (imported) return new Response(imported, { status: 409 });
    const body = await readBody(req, settingsBody);
    if (typeof body === "string") return badRequest(body);
    // Read before the idle check: nothing may await between the check and the append.
    const listed = body.model === undefined ? undefined : await listModelsQuickly(deps.models);
    if (deps.replies.isRunning(thread)) return new Response("Wait for the reply to end before changing its model or effort", { status: 409 });
    if (isHeld(thread)) return new Response("Wait for this chat's compaction or rewind to end before changing its model or effort.", { status: 409 });

    // A branch's model and effort include the changes it inherited.
    const view = branchView((id) => threadEvents(db, id), thread);
    const now = threadSettings(view);
    if (body.agentOption) {
      const options = latestAgentOptions(view, threadProvider(view));
      const refused = agentOptionRefusal(options, body.agentOption);
      if (refused) return new Response(refused, { status: 409 });
      const option = options.find((each) => each.id === body.agentOption!.configId)!;
      const changesOption = agentChoice(option, agentPicks(view)) !== body.agentOption.value;
      if (!changesOption) return Response.json({ ok: true });
      append(thread, "agent.option_set", body.agentOption);
      // Saved either way; a refusal now is the owner's to see, and the next turn says it again.
      try {
        await deps.replies.configureAgent?.(thread);
      } catch (err) {
        return new Response((err as Error).message, { status: 409 });
      }
      return Response.json({ ok: true });
    }
    const changesModel = body.model !== undefined && body.model !== now.model;
    // A chat keeps its provider: only the model changes, and only within it.
    if (changesModel) {
      const refused = modelRefusal(listed, threadProvider(view), body.model!);
      if (refused) return new Response(refused, { status: 409 });
    }
    const changesEffort = body.effort !== undefined && body.effort !== now.effort;
    // The chat's system prompt named the model it started on; this note,
    // read with the owner's next message, names the new one.
    if (changesModel) {
      append(thread, "thread.model_changed", { model: body.model });
      const settings = readSettings(settingsFile(deps)).settings;
      const facts = modelFacts(threadProvider(view), body.model!, listed, settings);
      if (settings.awareness !== false) append(thread, "msg.system", { text: switchNote(facts) });
    }
    if (changesEffort) append(thread, "thread.effort_changed", { effort: body.effort });
    // Only the owner's picker posts here, so this is the owner's pick: new
    // chats may start on it (docs/spec/new-thread.md, 2026-12-18).
    if (body.model !== undefined) writeLastModel(lastModelFile(settingsFile(deps)), { model: body.model, provider: threadProvider(view) });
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
    ...createSetupRoutes(guard, { checkPeer: deps.checkPeer }),
    ...createThreadRoutes(deps),
    "/api/threads/:id/messages": { POST: guarded(postMessage) },
    "/api/threads/:id/stop": { POST: guarded(postStop) },
    "/api/threads/:id/redact": { POST: guarded(postRedact) },
    "/api/threads/:id/settings": { POST: guarded(postSettings) },
    "/api/threads/:id/permissions/:askId": { POST: guarded(postAnswer) },
    ...createRewindRoutes(deps),
    ...createBranchRoutes(deps),
    ...createChildrenRoutes(deps),
    ...createCompactionRoutes(deps),
    ...createObserveRoutes(deps),
    // Last of the workspace-change work on purpose: served only now that the
    // loop, checkpoints, permissions and peers all read where a chat works.
    ...createWorkspaceRoutes(deps),
    "/api/log": { GET: guarded(getLog) },
    "/api/models": { GET: guarded(getModels) },
    ...createSettingsRoutes(deps),
    ...createGuardRailRoutes({ ...deps, peerCheckOff: deps.checkPeer === "self-test-not-passed" }),
    ...createYoloRoutes(deps),
    ...createSearchRoutes(deps),
    ...createImportRoutes(deps),
    ...createMetricsRoutes(deps),
    ...createActivityRoutes(deps),
    ...createUpdateRoutes(deps),
    ...createInstructionsRoutes(deps),
    ...createSkillsRoutes(deps),
    ...createMemoryRoutes(deps),
    ...createConnectorRoutes(deps),
    ...createBrowserRoutes(deps),
    ...createDownloadRoutes({ db, guard, permissionsFile: join(config.home, "permissions.json") }),
  };
}
