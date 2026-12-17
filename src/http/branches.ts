// Forking a conversation (docs/spec/branches.md, "The routes"). A branch is a
// thread whose history is a view of its parent's, cut at a fork point, so
// the route writes only the branch's thread.created and, when later steps
// may have changed files, a note; the view does the rest.
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { branchOf, branchView, forkPoint, forkPrefix, joinView } from "../branches/view.ts";
import { loadLimits } from "../permissions/limits.ts";
import { appendEvent, eventsOfTypes, threadEvents } from "../store/events.ts";
import type { BranchPoint, EventData, StoredEvent } from "../types.ts";
import { currentWorkspace } from "../workspace/current.ts";
import { holdFolder, restoreFiles, sameFiles, unsafeCheckpointFolder } from "./rewind.ts";
import { badRequest, type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";
import { newThreadDefaults } from "./settings.ts";

type Server = { upgrade?: unknown };

const id = z.string().min(1).max(200);
const branchBody = z.object({
  at: id,
  how: z.enum(["after", "edit"]),
  files: z.enum(["keep", "rewind"]).optional(),
  checkpointFiles: z.array(z.string()).max(1000).optional(),
  clientId: id,
});

const sharedQuery = z.object({ event: id });

const FILES_NOTE =
  "This conversation was branched from an earlier point. Files in the workspace may have changed since then; re-read files before editing them.";

// Every thread of `thread`'s chat whose view holds the event, archived ones
// and side questions included: redacting it blanks it in each of them.
export function sharedBy(db: Database, thread: string, eventId: string): { id: string; title: string; archived: boolean }[] {
  type Row = { id: string; title: string; archived: number; branchFrom: string | null };
  const sql = "SELECT id, title, archived, branch_from AS branchFrom FROM threads WHERE chat = (SELECT chat FROM threads WHERE id = ?) ORDER BY updated_at DESC";
  const rows = db.query<Row, [string]>(sql).all(thread);
  const stored = db.query<{ thread: string }, [string]>("SELECT thread FROM events WHERE id = ?").get(eventId);
  // Each view is built once, from its parent's, so this costs one pass over
  // the history per thread rather than one per thread and ancestor.
  const views = new Map<string, StoredEvent[]>();
  function viewOf(id: string): StoredEvent[] {
    const built = views.get(id);
    if (built) return built;
    const own = threadEvents(db, id);
    const branch = branchOf(own);
    const view = branch ? joinView(forkPrefix(viewOf(branch.from), branch.after, branch.through), own) : own;
    views.set(id, view);
    return view;
  }
  // A branch holds the event only if its parent's view holds it and its
  // fork kept it, so the search starts at the thread that stores it and
  // goes down through those that hold it: no view is built where it can't be.
  const holders = rows.filter((row) => row.id === stored?.thread);
  for (let i = 0; i < holders.length; i++) {
    const children = rows.filter((row) => row.branchFrom === holders[i]!.id);
    holders.push(...children.filter((child) => viewOf(child.id).some((event) => event.id === eventId)));
  }
  const inListOrder = rows.filter((row) => holders.includes(row));
  return inListOrder.map((row) => ({ id: row.id, title: row.title, archived: row.archived === 1 }));
}

export function createBranchRoutes(deps: HttpDeps) {
  const { db } = deps;
  type Row = { chat: string; branchFrom: string | null; kind: string | null };
  const findThread = db.query<Row, [string]>("SELECT chat, branch_from AS branchFrom, kind FROM threads WHERE id = ?");
  const chatThreads = db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE chat = ?");
  const findByClientId = db.query<{ thread: string; how: string }, [string, string]>(
    "SELECT thread, json_extract(raw, '$.data.branch.how') AS how FROM events WHERE type = 'thread.created' AND json_extract(raw, '$.data.branch.chat') = ? AND json_extract(raw, '$.data.branch.clientId') = ?",
  );

  const storeBranch = db.transaction((thread: string, created: EventData["thread.created"], note: boolean) => {
    const events = [appendEvent(db, deps.node, deps.clock, { thread, type: "thread.created", data: created })];
    if (note) events.push(appendEvent(db, deps.node, deps.clock, { thread, type: "msg.system", data: { text: FILES_NOTE } }));
    return events;
  });

  const storeRewindFork = db.transaction((from: string, restored: EventData["checkpoint.restored"], branch: string, created: EventData["thread.created"]) => {
    const count = restored.files.length === 1 ? "1 file was restored" : `${restored.files.length} files were restored`;
    const text = `The owner rewound workspace files to an earlier point of this conversation to start another branch from there; ${count}. Re-read files before editing them.`;
    return [
      appendEvent(db, deps.node, deps.clock, { thread: from, type: "checkpoint.restored", data: restored }),
      appendEvent(db, deps.node, deps.clock, { thread: from, type: "msg.system", data: { text } }),
      appendEvent(db, deps.node, deps.clock, { thread: branch, type: "thread.created", data: created }),
    ];
  });

  // "Rewind files to this point": the files go back to the first checkpoint
  // of the branch's folder after the fork point, as an ordinary rewind in
  // the parent, whose files are the ones that change. The branch forked
  // before it, so it never sees the note, and needs none. A Response when it
  // refused, else undefined.
  async function forkRewinding(from: string, branch: string, created: EventData["thread.created"], checkpoint: StoredEvent, confirmed: string[]) {
    const { commit } = checkpoint.data as EventData["checkpoint.created"];
    // postBranch picks only a checkpoint of the branch's folder.
    const folder = created.workspace!;
    const unsafe = unsafeCheckpointFolder(folder);
    if (unsafe) return unsafe;
    const held = holdFolder(deps, from, folder);
    if (held instanceof Response) return held;
    try {
      const changed = await deps.checkpoints.changedSince(folder, commit);
      if (!sameFiles(changed, confirmed)) return Response.json({ files: changed }, { status: 412 });
      const result = await restoreFiles(deps, folder, commit);
      if (result instanceof Response) return result;
      const restored = { checkpointEventId: checkpoint.id, ...result, workspace: folder, forBranch: branch };
      for (const event of storeRewindFork.immediate(from, restored, branch, created)) deps.bus.publish({ type: "event", event });
      return undefined;
    } finally {
      for (const thread of held) deps.replies.release(thread);
    }
  }

  // Forks between a thread and its chat's root.
  function depthOf(thread: string): number {
    let depth = 0;
    for (let row = findThread.get(thread); row?.branchFrom; row = findThread.get(row.branchFrom)) depth++;
    return depth;
  }

  // The branch starts with the root's model, effort, system and tools, so its
  // requests start with the same bytes, in the folder its parent was in at
  // the fork point: the root's, then every move the view holds up to there.
  // `read` is the parent's view up to the fork point.
  function createdFor(read: StoredEvent[], branch: BranchPoint): EventData["thread.created"] {
    const root = eventsOfTypes(db, ["thread.created"], branch.chat)[0]!;
    const { model, effort, system, tools } = root.data as EventData["thread.created"];
    const workspace = currentWorkspace([root, ...read]);
    const created: EventData["thread.created"] = { title: newThreadDefaults(deps).title, model, effort, system, branch };
    if (workspace !== undefined) created.workspace = workspace;
    if (tools !== undefined) created.tools = tools;
    return created;
  }

  // "Retry" starts the branch's reply; "Edit" returns your message's text for
  // you to change and send; "Branch from here" starts nothing.
  async function postBranch(req: Request & { params: { id: string } }): Promise<Response> {
    const from = req.params.id;
    const row = findThread.get(from);
    if (!row) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, branchBody);
    if (typeof body === "string") return badRequest(body);
    // A rewind holds the chat's threads in the folder it restores until its
    // note is stored. The branch may work in that folder, so the fork waits,
    // as a message does: nothing it stores or starts lands mid-restore.
    for (const other of chatThreads.all(row.chat)) await deps.replies.untilReleased(other.id);
    const view = branchView((thread) => threadEvents(db, thread), from);
    const at = view.find((event) => event.id === body.at);
    if (!at) return new Response("No such event in this thread", { status: 404 });
    const draft = body.how === "edit" ? (at.data as EventData["msg.user"]).text : undefined;
    // A client retrying after a dropped response must not get a second branch.
    const earlier = findByClientId.get(row.chat, body.clientId);
    // Only the same kind of branch is a retry: another kind under one id is a client bug, and
    // handing back the first branch would answer a Retry with an edit that starts no reply.
    if (earlier && earlier.how !== body.how) return new Response("That request id already made a different kind of branch.", { status: 409 });
    if (earlier) return Response.json({ thread: earlier.thread, draft });

    if (row.kind === "btw") return new Response("A side question can't be branched. Continue it as a branch instead.", { status: 409 });
    const { maxDepth } = loadLimits().limits.branches;
    if (depthOf(from) >= maxDepth) return new Response(`This branch is ${maxDepth} forks deep. Branch from an earlier branch instead.`, { status: 409 });
    const point = forkPoint(view, body.at, body.how);
    if ("refused" in point) return badRequest(point.refused);

    const branch: BranchPoint = { chat: row.chat, from, ...point, how: body.how, clientId: body.clientId };
    const throughIndex = view.findIndex((event) => event.id === point.through);
    const thread = Bun.randomUUIDv7();
    const created = createdFor(view.slice(0, throughIndex + 1), branch);
    // A later step's checkpoint of the branch's folder: files there may have
    // changed since the fork point. One the parent took after moving to
    // another folder doesn't count, and rewinding to it would undo the
    // parent's work there. One stored before chats could move is of the
    // folder they never left.
    const laterCheckpoints = view.slice(throughIndex + 1).filter((event) => event.type === "checkpoint.created");
    const checkpoint = laterCheckpoints.find((event) => {
      const { workspace } = event.data as EventData["checkpoint.created"];
      return (workspace ?? created.workspace) === created.workspace;
    });
    if (body.files === "rewind") {
      if (!checkpoint) return badRequest("No step after this point changed files, so there is nothing to rewind.");
      const refused = await forkRewinding(from, thread, created, checkpoint, body.checkpointFiles ?? []);
      if (refused) return refused;
    } else {
      const events = storeBranch.immediate(thread, created, checkpoint !== undefined);
      for (const event of events) deps.bus.publish({ type: "event", event });
    }
    const isRetry = body.how === "after" && at.type === "msg.user";
    if (isRetry) deps.replies.start(thread);
    return Response.json({ thread, draft });
  }

  // For the redaction dialog: who else blanking this event would reach.
  function getShared(req: Request & { params: { id: string } }): Response {
    if (!findThread.get(req.params.id)) return new Response("No such thread", { status: 404 });
    const query = sharedQuery.safeParse(Object.fromEntries(new URL(req.url).searchParams));
    if (!query.success) return badRequest(z.prettifyError(query.error));
    return Response.json({ branches: sharedBy(db, req.params.id, query.data.event) });
  }

  function guarded<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return async (req: R, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  }

  return {
    "/api/threads/:id/branch": { POST: guarded(postBranch) },
    "/api/threads/:id/shared": { GET: guarded(getShared) },
  };
}
