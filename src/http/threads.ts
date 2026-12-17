// Listing threads, starting new ones, naming one from its first message, and
// the owner renaming one.
import { z } from "zod";
import { effortFor } from "../settings/file.ts";
import { appendEvent, listThreads } from "../store/events.ts";
import { toApiTools } from "../tools/registry.ts";
import type { EventData, ModelInfo } from "../types.ts";
import { checkFolder } from "../workspace/folder.ts";
import { badRequest, type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";
import { newThreadDefaults, newThreadTools } from "./settings.ts";

type Server = { upgrade?: unknown };

// A bare new thread waits this long for the model list, then keeps the
// default; the real list goes over the network, like chooseLlm's at start-up.
const MODEL_LIST_WAIT_MS = 1500;
// As long as a title the peers seam shows (TITLE_LENGTH in src/peers/seam.ts).
const AUTO_TITLE_LENGTH = 80;

const effortLevel = z.enum(["low", "medium", "high", "xhigh", "max"]);

const newThreadBody = z.object({
  title: z.string().min(1).max(200).optional(),
  model: z.string().min(1).optional(),
  effort: effortLevel.optional(),
  workspace: z.string().min(1).optional(),
});

const renameBody = z.object({ title: z.string().trim().min(1).max(200) });
const archiveBody = z.object({ archived: z.boolean() });

// A thread still under the default title takes one from the owner's first
// message: the built-in default or the settings' one. Only the one threads
// row and the small settings file are read unless the title is a default.
// The messages route calls it inside the message's own transaction.
export function autoTitle(deps: HttpDeps, thread: string, text: string): EventData["thread.renamed"] | undefined {
  // db.query caches each statement, so these are prepared once per database.
  const threadTitle = deps.db.query<{ title: string }, [string]>("SELECT title FROM threads WHERE id = ?");
  const ownerMessage = deps.db.query<{ found: number }, [string]>(
    "SELECT 1 AS found FROM events WHERE type = 'msg.user' AND thread = ? AND json_extract(raw, '$.data.from') IS NULL LIMIT 1",
  );
  const current = threadTitle.get(thread)?.title;
  const isUntitled = current === deps.defaults.title || current === newThreadDefaults(deps).title;
  if (!isUntitled || ownerMessage.get(thread)) return undefined;
  const firstLine = text.trim().split("\n")[0]!;
  const title = firstLine.trim().slice(0, AUTO_TITLE_LENGTH);
  if (!title) return undefined;
  return { title, auto: true };
}

export function createThreadRoutes(deps: HttpDeps) {
  const findThread = deps.db.query<{ title: string; archived: number }, [string]>("SELECT title, archived FROM threads WHERE id = ?");

  function append(thread: string, type: keyof EventData, data: unknown) {
    const event = appendEvent(deps.db, deps.node, deps.clock, { thread, type, data });
    deps.bus.publish({ type: "event", event });
  }

  function getThreads(): Response {
    const threads = listThreads(deps.db).map((t) => ({ ...t, running: deps.replies.isRunning(t.id) }));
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
    const checked = checkFolder(body.workspace ?? defaults.workspace);
    if ("problem" in checked) return badRequest(checked.problem);
    const workspace = checked.folder;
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
      tools: toApiTools(newThreadTools(deps)),
    };
    const event = appendEvent(deps.db, deps.node, deps.clock, { thread, type: "thread.created", data });
    deps.bus.publish({ type: "event", event });
    // The first snapshot of a big workspace takes minutes. Taken now, in the
    // background, it warms the shadow repo, so the checkpoint before the
    // model's first edit only records what changed since.
    deps.checkpoints.snapshot(workspace).catch((err) => console.error(`desk: no first snapshot of ${workspace}`, err));
    return Response.json({ id: thread });
  }

  // A title is only a label: no reply reads it, so a rename is fine mid-reply.
  // The same title again changes nothing.
  async function postRename(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, renameBody);
    if (typeof body === "string") return badRequest(body);
    // Read after the body arrives, in the append's turn: another request may
    // have renamed the thread while this body was on its way.
    const current = findThread.get(thread)!;
    if (body.title !== current.title) append(thread, "thread.renamed", { title: body.title });
    return Response.json({ ok: true });
  }

  // Archiving is refused while the thread replies, so nothing out of sight is
  // working; restoring never is.
  // AB has no function to release a chat's claims or withdraw its waiting
  // messages yet; claims lapse 10 minutes after the last reply anyway.
  async function postArchive(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, archiveBody);
    if (typeof body === "string") return badRequest(body);
    const archivesRunning = body.archived && deps.replies.isRunning(thread);
    if (archivesRunning) return new Response("Stop the reply before archiving this thread", { status: 409 });
    // Read after the body arrives, as in postRename.
    const isArchived = findThread.get(thread)!.archived === 1;
    if (body.archived !== isArchived) append(thread, "thread.archived", { archived: body.archived });
    return Response.json({ ok: true });
  }

  function guarded<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return async (req: R, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  }
  return {
    "/api/threads": { GET: guarded(getThreads), POST: guarded(postThread) },
    "/api/threads/:id/rename": { POST: guarded(postRename) },
    "/api/threads/:id/archive": { POST: guarded(postArchive) },
  };
}
