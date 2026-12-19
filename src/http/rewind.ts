// Rewinding a thread's workspace files to a checkpoint, and the list of
// files a rewind would change. Review changes as enforcement code: a rewind
// writes into the workspace, outside any tool call and its permission check.
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { IncompleteRewind } from "../checkpoints/git.ts";
import { branchView } from "../branches/view.ts";
import { workspaceProblem } from "../sandbox/index.ts";
import { appendEvent, threadEvents, threadWorkspace } from "../store/events.ts";
import { swappedFolder } from "../tools/paths.ts";
import type { EventData } from "../types.ts";
import { badRequest, type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };
// current: the chat still works in the checkpoint's folder.
type Checkpoint = { workspace: string; current: boolean; commit: string; label: string };

// `files` is the list the owner confirmed, which must still be what changes.
const rewindBody = z.object({
  checkpointEventId: z.string().min(1),
  files: z.array(z.string()),
});

export function sameFiles(a: string[], b: string[]): boolean {
  return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
}

// A checkpoint's folder may have been moved, removed or swapped for a link
// since; git run through a link would diff or restore wherever it points.
export function unsafeCheckpointFolder(folder: string): Response | undefined {
  if (swappedFolder(folder)) {
    const reason = `${folder} was moved, removed or replaced by a link since this checkpoint, so desk won't restore into it.`;
    return new Response(reason, { status: 409 });
  }
  const problem = workspaceProblem(folder);
  if (problem) return new Response(problem, { status: 409 });
  return undefined;
}

// The threads of `thread`'s family that work in `folder`, a side question
// apart, since it changes no files: a rewind there restores files under
// each. The family is everything with its root: the chat, its branches,
// and the chats started under it and above it (docs/spec/child-chats.md,
// decision 11), since one writer per folder holds across all of them.
function folderThreads(db: Database, thread: string, folder: string): { id: string; title: string }[] {
  const sql = "SELECT id, title FROM threads WHERE root = (SELECT root FROM threads WHERE id = ?) AND workspace = ? AND (kind IS NULL OR kind != 'btw')";
  return db.query<{ id: string; title: string }, [string, string]>(sql).all(thread, folder);
}

// Holds `thread` and every thread of its family that works in `folder`, so
// none may start a step until the rewind's note is stored. Holds none of
// them when one runs. The caller releases what it held.
export function holdFolder(deps: HttpDeps, thread: string, folder: string): string[] | Response {
  const threads = [...new Set([thread, ...folderThreads(deps.db, thread, folder).map((row) => row.id)])];
  const held: string[] = [];
  let busy: string | undefined;
  for (const each of threads) {
    if (!deps.replies.hold(each)) {
      busy = each;
      break;
    }
    held.push(each);
  }
  if (held.length === threads.length) return held;
  for (const each of held) deps.replies.release(each);
  if (held.length === 0) return new Response("Stop the reply before rewinding", { status: 409 });
  const chatOf = (id: string) => deps.db.query<{ chat: string }, [string]>("SELECT chat FROM threads WHERE id = ?").get(id)?.chat;
  const isOwnChat = chatOf(busy!) === chatOf(thread);
  if (isOwnChat) return new Response(`Stop the replies in this chat's branches that work in ${folder} first.`, { status: 409 });
  return new Response(`Stop the replies in the chats above and under this one that work in ${folder} first.`, { status: 409 });
}

// The rewind's record and its note, stored together; the request builder
// places the note after the next user message.
const storeRewind = (deps: HttpDeps, thread: string, restored: EventData["checkpoint.restored"], note: EventData["msg.system"]) =>
  deps.db.transaction(() => [
    appendEvent(deps.db, deps.node, deps.clock, { thread, type: "checkpoint.restored", data: restored }),
    appendEvent(deps.db, deps.node, deps.clock, { thread, type: "msg.system", data: note }),
  ]).immediate();

// A rewind that stopped part-way has still changed files, so it is recorded
// like any other, with what it restored and what it left, and can be undone.
// Fixed desk text with no path, as every operator note is.
function recordIncompleteRewind(deps: HttpDeps, about: RewindAbout, folder: string, commitBefore: string, partial: IncompleteRewind) {
  if (partial.restored.length === 0 && !partial.mayHaveChanged) return;
  const { thread, checkpointEventId } = about;
  // Stored as plain lines like a whole rewind's: the request builder sends `files` to the model.
  const files = partial.restored.map(storableName);
  const leftInPlace = partial.leftInPlace.map(storableName);
  const restored: EventData["checkpoint.restored"] = { checkpointEventId, files, commitBefore, workspace: folder, leftInPlace };
  const text = `The owner tried to rewind workspace files and it stopped part-way. Files restored: ${partial.restored.length}; files that may still differ from the checkpoint: ${partial.leftInPlace.length}. Re-read files before editing them.`;
  for (const event of storeRewind(deps, thread, restored, { text })) deps.bus.publish({ type: "event", event });
}

// Where a rewind is recorded, should it stop part-way. A fork's names no
// branch: it is never made when the rewind fails.
type RewindAbout = { thread: string; checkpointEventId: string };

// A character that draws nothing, reorders text or breaks a line. The same
// set as the approval cards' escapes (web/hidden.tsx), plus newline and tab.
const HIDDEN = /\p{C}|[^\P{Z} ]|[\p{Default_Ignorable_Code_Point}\u2800\u{1D159}]/gu;
const MAX_NAME_LENGTH = 200;

// The model can write file names, and the request builder sends the stored
// list to it as the owner's own note. A name with a line break could start
// a line that reads as the owner's words, so the list is stored as one plain
// line per file, hidden characters shown as [U+000A] and long names cut. The
// cut counts code points of the raw name, before escaping: cutting the escaped
// text by UTF-16 units could split an emoji or an escape, and the event that
// holds a lone surrogate can never be edited.
export function storableName(name: string): string {
  const codePoints = Array.from(name);
  const isLong = codePoints.length > MAX_NAME_LENGTH;
  const kept = isLong ? codePoints.slice(0, MAX_NAME_LENGTH).join("") : name;
  const shown = kept.replace(HIDDEN, (char) => `[U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`);
  return isLong ? `${shown}[cut]` : shown;
}

// The files as they are now are recorded first, so the rewind loses nothing:
// not the last step's writes, which no checkpoint holds, nor the owner's
// own edits. Either way no file has changed on a 409 that says "nothing was
// changed": snapshot only records, and restore refuses as a whole, before
// changing anything, when files are in its way. A rewind that stops
// part-way is recorded, and also answers 409.
export async function restoreFiles(deps: HttpDeps, folder: string, commit: string, about: RewindAbout): Promise<{ files: string[]; commitBefore: string } | Response> {
  let commitBefore: string | undefined;
  try {
    commitBefore = await deps.checkpoints.snapshot(folder);
    const restored = await deps.checkpoints.restore(folder, commit);
    return { files: restored.map(storableName), commitBefore };
  } catch (err) {
    if (err instanceof IncompleteRewind && commitBefore !== undefined) recordIncompleteRewind(deps, about, folder, commitBefore, err);
    return new Response(err instanceof Error ? err.message : String(err), { status: 409 });
  }
}

export function createRewindRoutes(deps: HttpDeps) {
  const { db } = deps;
  const findThread = db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE id = ?");

  // A point this thread's files can be rewound to: a checkpoint before a
  // step, or the files as they were just before a rewind, so that rewind can
  // itself be undone. Its workspace is the folder the snapshot is of, which
  // the chat may have left since: a rewind restores that folder's files and
  // never moves the chat back. One stored before chats could move names no
  // folder, and is of the folder the thread was created in.
  function findCheckpoint(thread: string, eventId: string): Checkpoint | undefined {
    // A branch may rewind to a checkpoint it inherited.
    const events = branchView((id) => threadEvents(db, id), thread);
    const point = events.find((event) => event.id === eventId);
    const created = events.find((event) => event.type === "thread.created");
    const createdIn = (created?.data as EventData["thread.created"] | undefined)?.workspace;
    let found: { commit: string; label: string; workspace?: string } | undefined;
    if (point?.type === "checkpoint.created") {
      const { commit, step, workspace } = point.data as EventData["checkpoint.created"];
      found = { commit, label: `to before step ${step}`, workspace };
    }
    if (point?.type === "checkpoint.restored") {
      const { commitBefore, workspace } = point.data as EventData["checkpoint.restored"];
      found = { commit: commitBefore, label: "back to before an earlier rewind", workspace };
    }
    const workspace = found?.workspace ?? createdIn;
    if (!found || !workspace) return undefined;
    return { ...found, workspace, current: workspace === threadWorkspace(db, thread) };
  }

  async function getChanges(req: Request & { params: { id: string; eventId: string } }): Promise<Response> {
    const checkpoint = findCheckpoint(req.params.id, req.params.eventId);
    if (!checkpoint) return new Response("No such checkpoint in this thread", { status: 404 });
    const unsafe = unsafeCheckpointFolder(checkpoint.workspace);
    if (unsafe) return unsafe;
    const files = await deps.checkpoints.changedSince(checkpoint.workspace, checkpoint.commit);
    // The confirm names the folder when the chat no longer works in it, and
    // the family's other threads there, whose files change too.
    const changes = { files, workspace: checkpoint.workspace, current: checkpoint.current };
    const sharedWith = folderThreads(db, req.params.id, checkpoint.workspace).filter((row) => row.id !== req.params.id);
    return Response.json(sharedWith.length > 0 ? { ...changes, sharedWith } : changes);
  }

  // Only while idle, and the thread and the family's others in that folder are
  // held until the note is stored, so no tool changes files as they are
  // restored and no reply misses the note.
  async function postRewind(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, rewindBody);
    if (typeof body === "string") return badRequest(body);
    const checkpoint = findCheckpoint(thread, body.checkpointEventId);
    if (!checkpoint) return new Response("No such checkpoint in this thread", { status: 404 });
    const unsafe = unsafeCheckpointFolder(checkpoint.workspace);
    if (unsafe) return unsafe;
    const held = holdFolder(deps, thread, checkpoint.workspace);
    if (held instanceof Response) return held;
    try {
      // A file that changed after the owner's confirm would be restored unseen,
      // so they are shown the list as it is now instead.
      const changed = await deps.checkpoints.changedSince(checkpoint.workspace, checkpoint.commit);
      if (!sameFiles(changed, body.files)) return Response.json({ files: changed }, { status: 412 });
      return await rewind(thread, body.checkpointEventId, checkpoint);
    } finally {
      for (const each of held) deps.replies.release(each);
    }
  }

  // The note and the file list are stored together; the request builder
  // places them after the next user message.
  async function rewind(thread: string, checkpointEventId: string, checkpoint: Checkpoint) {
    const result = await restoreFiles(deps, checkpoint.workspace, checkpoint.commit, { thread, checkpointEventId });
    if (result instanceof Response) return result;
    const { files, commitBefore } = result;
    const restored = files.length === 1 ? "1 file was restored" : `${files.length} files were restored`;
    // Fixed desk text with no path, as every operator note is.
    const where = checkpoint.current ? "workspace files" : "files in this chat's earlier workspace folder";
    const stillHere = checkpoint.current ? "" : " This chat still works in its current folder.";
    const text = `The owner rewound ${where} ${checkpoint.label}; ${restored}.${stillHere} Re-read files before editing them.`;
    // The folder is recorded, so undoing this rewind restores the same one.
    const events = storeRewind(deps, thread, { checkpointEventId, files, commitBefore, workspace: checkpoint.workspace }, { text });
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
