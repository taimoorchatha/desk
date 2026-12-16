// Listing threads, starting new ones, and naming one from its first message.
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { workspaceProblem } from "../sandbox/index.ts";
import { effortFor } from "../settings/file.ts";
import { appendEvent, listThreads } from "../store/events.ts";
import { expandHome } from "../tools/paths.ts";
import { builtinTools, toApiTools } from "../tools/registry.ts";
import type { EventData, ModelInfo } from "../types.ts";
import { badRequest, type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";
import { newThreadDefaults } from "./settings.ts";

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
    const event = appendEvent(deps.db, deps.node, deps.clock, { thread, type: "thread.created", data });
    deps.bus.publish({ type: "event", event });
    // The first snapshot of a big workspace takes minutes. Taken now, in the
    // background, it warms the shadow repo, so the checkpoint before the
    // model's first edit only records what changed since.
    deps.checkpoints.snapshot(workspace).catch((err) => console.error(`desk: no first snapshot of ${workspace}`, err));
    return Response.json({ id: thread });
  }

  const guarded = (handler: (req: Request) => Response | Promise<Response>) => async (req: Request, server: Server) =>
    withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  return { "/api/threads": { GET: guarded(getThreads), POST: guarded(postThread) } };
}
