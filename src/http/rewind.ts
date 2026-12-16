// Rewinding a thread's workspace files to a checkpoint, and the list of
// files a rewind would change. Review changes as enforcement code: a rewind
// writes into the workspace, outside any tool call and its permission check.
import { z } from "zod";
import { workspaceProblem } from "../sandbox/index.ts";
import { appendEvent, threadEvents } from "../store/events.ts";
import { swappedFolder } from "../tools/paths.ts";
import type { EventData } from "../types.ts";
import { badRequest, type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };

// `files` is the list the owner confirmed, which must still be what changes.
const rewindBody = z.object({
  checkpointEventId: z.string().min(1),
  files: z.array(z.string()),
});

function sameFiles(a: string[], b: string[]): boolean {
  return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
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

export function createRewindRoutes(deps: HttpDeps) {
  const { db } = deps;
  const findThread = db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE id = ?");

  const storeRewind = db.transaction((thread: string, restored: EventData["checkpoint.restored"], note: EventData["msg.system"]) => [
    appendEvent(db, deps.node, deps.clock, { thread, type: "checkpoint.restored", data: restored }),
    appendEvent(db, deps.node, deps.clock, { thread, type: "msg.system", data: note }),
  ]);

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

  function guarded<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return async (req: R, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  }

  return {
    "/api/threads/:id/checkpoints/:eventId/changes": { GET: guarded(getChanges) },
    "/api/threads/:id/rewind": { POST: guarded(postRewind) },
  };
}
