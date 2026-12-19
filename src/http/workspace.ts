// The owner's move of a chat to another folder, and the folders the picker
// offers. Review changes as enforcement code: a move decides where the
// chat's commands may write from its next step on.
// See docs/spec/workspace-change.md, "The owner's change".
import { z } from "zod";
import { appendEvent, threadWorkspace } from "../store/events.ts";
import type { AppendInput } from "../types.ts";
import { listFolders } from "../workspace/browse.ts";
import { moveWrites } from "../workspace/change.ts";
import { checkFolder } from "../workspace/folder.ts";
import { badRequest, type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";
import { newThreadDefaults } from "./settings.ts";

type Server = { upgrade?: unknown };
type Recent = { path: string; threads: number; problem?: string };

const RECENT_FOLDERS = 10;

// `from` is the folder the page showed as current. A second tab, or "Move
// back" on an older notice, would otherwise move the chat somewhere the owner
// didn't mean, or resolve a relative path against a folder they never saw.
const moveBody = z.object({
  path: z.string().min(1).max(4096),
  from: z.string().max(4096),
  keepRules: z.boolean().optional(),
});
type MoveBody = z.infer<typeof moveBody>;

function conflict(text: string): Response {
  return new Response(text, { status: 409 });
}

export function createWorkspaceRoutes(deps: HttpDeps) {
  const { db } = deps;
  const findThread = db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE id = ?");
  const recentFolders = db.query<Recent, [number]>(
    "SELECT workspace AS path, COUNT(*) AS threads FROM threads WHERE workspace IS NOT NULL GROUP BY workspace ORDER BY MAX(updated_at) DESC LIMIT ?",
  );
  const store = db.transaction((writes: AppendInput[]) => writes.map((write) => appendEvent(db, deps.node, deps.clock, write)));

  // No await from reading the thread to the commit, so no claim, message or
  // second move can land between what moveWrites read and what it writes.
  function move(thread: string, body: MoveBody): Response {
    const current = threadWorkspace(db, thread);
    if (!current) return conflict("This thread was made before desk had workspaces. Start a new thread.");
    if (body.from !== current) return conflict(`This chat moved to ${current} meanwhile; check the folder and try again.`);
    const checked = checkFolder(body.path, current);
    if ("problem" in checked) return badRequest(checked.problem);
    const workspace = checked.folder;
    // As with the model and effort pickers, choosing what's set changes nothing.
    if (workspace === current) return Response.json({ workspace, previous: current, changed: false });

    const { writes, askers } = moveWrites(db, thread, workspace, { by: "owner", keepRules: body.keepRules });
    for (const event of store.immediate(writes)) deps.bus.publish({ type: "event", event });
    for (const asker of askers) deps.replies.wake(asker);
    // As for a new thread: warm the new folder's shadow repo in the background.
    deps.checkpoints.snapshot(workspace).catch((err) => console.error(`desk: no first snapshot of ${workspace}`, err));
    return Response.json({ workspace, previous: current, changed: true });
  }

  // Only while idle, as a rewind: a move between two steps the model didn't
  // ask for would act on paths it believes are elsewhere. A message posted
  // meanwhile waits for the release, so it is stored after the move's note.
  async function postWorkspace(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, moveBody);
    if (typeof body === "string") return badRequest(body);
    if (!deps.replies.hold(thread)) return conflict("Wait for the reply to end before moving this chat to another folder.");
    try {
      return move(thread, body);
    } finally {
      deps.replies.release(thread);
      // A message from another chat that arrived during the hold found the
      // thread held and wasn't taken in; nothing else would take it.
      deps.replies.wake(thread);
    }
  }

  // The folders of the most recently active chats, and the default for new
  // threads. One that no longer passes the check says why.
  function getWorkspaces(): Response {
    const recent = recentFolders.all(RECENT_FOLDERS);
    const configured = newThreadDefaults(deps).workspace;
    const checkedDefault = checkFolder(configured);
    const fallback = "folder" in checkedDefault ? checkedDefault.folder : configured;
    const hasDefault = recent.some((row) => row.path === fallback);
    const listed = hasDefault ? recent : [...recent.slice(0, RECENT_FOLDERS - 1), { path: fallback, threads: 0 }];
    for (const row of listed) {
      const checked = checkFolder(row.path);
      if ("problem" in checked) {
        row.problem = checked.problem;
        continue;
      }
      // A chat's folder is stored as its real path, so one that now resolves
      // elsewhere was swapped for a link since. The reply refuses to follow
      // it; offered here, one click would move the chat into the link's target.
      const isSwapped = checked.folder !== row.path;
      if (isSwapped) row.problem = `${row.path} is now a link to ${checked.folder}; desk won't follow it.`;
    }
    return Response.json(listed);
  }

  // The folder picker's listing; with no path, the owner's home.
  function getFolders(req: Request): Response {
    const path = new URL(req.url).searchParams.get("path") ?? undefined;
    const listed = listFolders(path);
    if ("problem" in listed) return badRequest(listed.problem);
    return Response.json(listed);
  }

  function guarded<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return async (req: R, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  }

  return {
    "/api/threads/:id/workspace": { POST: guarded(postWorkspace) },
    "/api/workspaces": { GET: guarded(getWorkspaces) },
    "/api/folders": { GET: guarded(getFolders) },
  };
}
