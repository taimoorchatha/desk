// Forking a conversation (docs/spec/branches.md, "The routes"). A branch is a
// thread whose history is a view of its parent's, cut at a fork point, so
// the route writes only the branch's thread.created and, when later steps
// may have changed files, a note; the view does the rest. A side topic, such
// as a /btw side question, is a branch too, that starts with your text.
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { agentName } from "../agents/names.ts";
import { branchOf, branchView, filesSinceFork, forkPoint, forkPrefix, joinView, lastCompleteItem, sideTopicPoint } from "../branches/view.ts";
import { carryNote } from "../children/carry.ts";
import { replyText } from "../llm/content.ts";
import { conversationOrder } from "../loop/request.ts";
import { createPeerSeam } from "../peers/seam.ts";
import { loadLimits } from "../permissions/limits.ts";
import { appendEvent, eventsOfTypes, threadEvents } from "../store/events.ts";
import type { AppendInput, BranchPoint, BtwQuote, EventData, PeerPending, StoredEvent } from "../types.ts";
import { currentWorkspace } from "../workspace/current.ts";
import { holdFolder, restoreFiles, sameFiles, unsafeCheckpointFolder } from "./rewind.ts";
import { badRequest, type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";
import { newThreadDefaults } from "./settings.ts";
import { autoTitle } from "./threads.ts";

type Server = { upgrade?: unknown };

const id = z.string().min(1).max(200);
const branchBody = z.object({
  at: id,
  how: z.enum(["after", "edit"]),
  files: z.enum(["keep", "rewind"]).optional(),
  checkpointFiles: z.array(z.string()).max(1000).optional(),
  clientId: id,
});
const text = z.string().min(1).max(20000);
const topicBody = z.object({ text, clientId: id });
// A /btw about part of one message (docs/spec/branches.md, "/btw").
const QUOTE_MAX = 2000;
const quoteBody = z.object({ event: id, text: z.string().trim().min(1).max(QUOTE_MAX), offset: z.number().int().min(0).max(1_000_000).optional() });
const btwBody = topicBody.extend({ quote: quoteBody.optional() });
const promoteBody = z.object({ text: text.optional(), subtask: z.boolean().optional(), clientId: id });
const sendResultBody = z.object({});

const sharedQuery = z.object({ event: id });

const FILES_NOTE =
  "This conversation was branched from an earlier point. Files in the workspace may have changed since then; re-read files before editing them.";
// A topic's notes are stored before your text, so they go out right after it.
const SIDE_QUESTION_NOTE =
  'The owner is asking this on the side, as a "by the way" question. Answer it briefly from the conversation so far. Don\'t call tools: they won\'t run here. Nothing said here reaches the main conversation.';
const SUBTASK_NOTE =
  "The owner started this branch as a side task while the main conversation goes on. Do the task above, then end with a short report. The main conversation may be changing files in the same folder at the same time.";
const PROMOTE_NOTE =
  "The owner turned the side question above into a branch of its own. Your tools work again from here, and this branch continues separately from the main conversation.";
const NOT_QUOTABLE = "The quoted message isn't in this chat before this point.";
const NOT_FROM_A_SIDE_QUESTION = "A side question can't be branched. Continue it as a branch instead.";
// A record of another program's chat is never sent to a model, so nothing
// may reply in it or fork it (docs/spec/import.md, decision 3).
const IMPORTED = "This chat was imported. Continue it to reply.";
const MID_TURN =
  "The agent ran tools earlier in this turn, and desk snapshots files only before each turn, so they can't be rewound to this point. Keep the files, or branch from the message that started the turn.";
// An agent names no window; import.md's decision 4 assumes this one for it.
const AGENT_WINDOW = 200_000;

// The quote goes into the question's own text, so the model reads it as the
// owner's words and the request builder needs nothing new. The panel takes
// this prefix off again to show the quote apart (tangents/quote.ts).
function aboutQuote(quote: string, question: string): string {
  const quoted = quote.split("\n").map((line) => `> ${line}`).join("\n");
  return `About this part:\n${quoted}\n\n${question}`;
}

// Only the owner's own messages and the model's replies can be quoted, and
// only ones the side question's view holds.
function isQuotable(view: StoredEvent[], event: string): boolean {
  const found = view.find((each) => each.id === event);
  if (found?.type === "msg.assistant") return true;
  return found?.type === "msg.user" && !(found.data as EventData["msg.user"]).from;
}

// How many side questions answer at once in one chat is the owner's
// btw.maxAtOnce: why one more may not start now, or undefined.
function answeringAtOnce(deps: HttpDeps, chat: string): string | undefined {
  const sideQuestions = deps.db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE chat = ? AND kind = 'btw'").all(chat);
  const answering = sideQuestions.filter((row) => deps.replies.isRunning(row.id)).length;
  const { maxAtOnce } = loadLimits().limits.btw;
  if (answering < maxAtOnce) return undefined;
  return `${maxAtOnce} side questions are already being answered. Wait for one to finish.`;
}

// For the messages route: an imported record takes no message, and a
// follow-up starts a side question that isn't answering, so it counts
// toward its chat's limit, as a new one does.
export function followUpRefusal(deps: HttpDeps, thread: string): string | undefined {
  const row = deps.db.query<{ chat: string; kind: string | null }, [string]>("SELECT chat, kind FROM threads WHERE id = ?").get(thread);
  if (row?.kind === "imported") return IMPORTED;
  const startsAnswering = row?.kind === "btw" && !deps.replies.isRunning(thread);
  if (!startsAnswering) return undefined;
  return answeringAtOnce(deps, row.chat);
}

// For routes that change a chat's settings: a record takes no change that
// would only matter to a model reading it.
export function importedRefusal(deps: HttpDeps, thread: string): string | undefined {
  const row = deps.db.query<{ kind: string | null }, [string]>("SELECT kind FROM threads WHERE id = ?").get(thread);
  return row?.kind === "imported" ? IMPORTED : undefined;
}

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
  type Row = { chat: string; branchFrom: string | null; kind: string | null; archived: number; parent: string | null; parentBy: string | null };
  const findThread = db.query<Row, [string]>("SELECT chat, branch_from AS branchFrom, kind, archived, parent, parent_by AS parentBy FROM threads WHERE id = ?");
  const titleOf = db.query<{ title: string }, [string]>("SELECT title FROM threads WHERE id = ?");
  const chatThreads = db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE chat = ?");
  const findByClientId = db.query<{ thread: string; how: string }, [string, string]>(
    "SELECT thread, json_extract(raw, '$.data.branch.how') AS how FROM events WHERE type = 'thread.created' AND json_extract(raw, '$.data.branch.chat') = ? AND json_extract(raw, '$.data.branch.clientId') = ?",
  );
  const rememberClientId = db.query("INSERT INTO client_ids (thread, client_id, event_id) VALUES (?, ?, ?)");
  const appendAll = db.transaction((inputs: AppendInput[]) => inputs.map((input) => appendEvent(db, deps.node, deps.clock, input)));
  // The peers seam, as the reply loop's tools use it, for a result the owner sends.
  const peers = createPeerSeam({
    db,
    append: (...inputs) => {
      for (const event of appendAll.immediate(inputs)) deps.bus.publish({ type: "event", event });
    },
    pending: (target) => deps.replies.wake(target),
    limits: () => loadLimits().limits.peers,
  });

  // A side question declares the chat's tools but never runs them, and an
  // agent runs its own, so a chat on an agent takes no side question or
  // subtask (docs/spec/acp.md, decision 7). Refused before anything is written.
  function agentRefusal(thread: string): Response | undefined {
    const created = eventsOfTypes(db, ["thread.created"], thread)[0]?.data as EventData["thread.created"] | undefined;
    const agent = agentName(created?.provider);
    if (!agent) return undefined;
    return new Response(`This chat runs on ${agent}, which keeps its own history, so it can't take a side question or subtask.`, { status: 409 });
  }

  // A branch on an agent opens a new session, which knows nothing of what came
  // before the fork, so it carries that as text (#117), as a continued record
  // does: a note the owner isn't shown, sent with the branch's first message.
  // The messages still waiting for a reply are left out, since a Retry sends
  // its message again; undefined when nothing came before.
  function agentCarry(from: string, prefix: StoredEvent[]): EventData["msg.system"] | undefined {
    const order = conversationOrder(prefix);
    let answered = order.length;
    while (order[answered - 1]?.type === "msg.user") answered--;
    const resent = new Set(order.slice(answered).map((item) => item.id));
    const { title } = titleOf.get(from)!;
    const carried = prefix.filter((event) => !resent.has(event.id));
    return carryNote(carried, { thread: from, title, contextWindow: AGENT_WINDOW, branched: true });
  }

  // A branch's first events: its thread.created, then desk's notes for it.
  function branchEvents(thread: string, created: EventData["thread.created"], notes: EventData["msg.system"][]): AppendInput[] {
    return [{ thread, type: "thread.created", data: created }, ...notes.map((data) => ({ thread, type: "msg.system", data }))];
  }

  // A side topic's first events: its thread.created, desk's notes, then your
  // text as its first message, which names the topic as a first message
  // names any thread, and whose clientId a retried message finds. `archive`
  // is a side question a promoted branch carries on, archived in one write.
  type Topic = { how: BranchPoint["how"]; notes: string[]; text: string; clientId: string; archive?: string; quote?: BtwQuote };
  const storeTopic = db.transaction((thread: string, created: EventData["thread.created"], topic: Topic) => {
    const add = (input: AppendInput) => appendEvent(db, deps.node, deps.clock, input);
    const events = [add({ thread, type: "thread.created", data: created })];
    for (const text of topic.notes) events.push(add({ thread, type: "msg.system", data: { text } }));
    // Named from the question alone, so the title never starts "About this part".
    const rename = autoTitle(deps, thread, topic.text);
    if (rename) events.push(add({ thread, type: "thread.renamed", data: rename }));
    const asked: EventData["msg.user"] = { text: topic.text, clientId: topic.clientId };
    if (topic.quote) {
      asked.text = aboutQuote(topic.quote.text, topic.text);
      asked.quote = topic.quote;
    }
    const first = add({ thread, type: "msg.user", data: asked });
    rememberClientId.run(thread, topic.clientId, first.id);
    events.push(first);
    if (topic.archive) events.push(add({ thread: topic.archive, type: "thread.archived", data: { archived: true } }));
    return events;
  });

  const storeRewindFork = db.transaction((from: string, restored: EventData["checkpoint.restored"], branch: AppendInput[]) => {
    const count = restored.files.length === 1 ? "1 file was restored" : `${restored.files.length} files were restored`;
    const text = `The owner rewound workspace files to an earlier point of this conversation to start another branch from there; ${count}. Re-read files before editing them.`;
    return [
      appendEvent(db, deps.node, deps.clock, { thread: from, type: "checkpoint.restored", data: restored }),
      appendEvent(db, deps.node, deps.clock, { thread: from, type: "msg.system", data: { text } }),
      ...branch.map((input) => appendEvent(db, deps.node, deps.clock, input)),
    ];
  });

  // "Rewind files to this point": the files go back to the first checkpoint
  // of the branch's folder after the fork point, as an ordinary rewind in
  // the parent, whose files are the ones that change. The branch forked
  // before it, so it never sees the note, and needs none. A Response when it
  // refused, else undefined.
  async function forkRewinding(from: string, branch: string, created: EventData["thread.created"], notes: EventData["msg.system"][], checkpoint: StoredEvent, confirmed: string[]) {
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
      const result = await restoreFiles(deps, folder, commit, { thread: from, checkpointEventId: checkpoint.id });
      if (result instanceof Response) return result;
      const restored = { checkpointEventId: checkpoint.id, ...result, workspace: folder, forBranch: branch };
      for (const event of storeRewindFork.immediate(from, restored, branchEvents(branch, created, notes))) deps.bus.publish({ type: "event", event });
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

  // The owner's branches.maxDepth, which bounds the recursion in branchView:
  // why a fork of `from` would go too deep, or undefined.
  function depthRefusal(from: string): string | undefined {
    const { maxDepth } = loadLimits().limits.branches;
    if (depthOf(from) < maxDepth) return undefined;
    return `This branch is ${maxDepth} forks deep. Branch from an earlier branch instead.`;
  }

  // A rewind holds the chat's threads in the folder it restores until its
  // note is stored. A new branch may work in that folder, so a fork waits,
  // as a message does: nothing it stores or starts lands mid-restore.
  async function untilChatReleased(chat: string) {
    for (const other of chatThreads.all(chat)) await deps.replies.untilReleased(other.id);
  }

  // The branch starts with the root's model, effort, system and tools, so its
  // requests start with the same bytes, in the folder its parent was in at
  // the fork point: the root's, then every move the view holds up to there.
  // It keeps the root's pinned connectors too, or its connector tools would
  // be sent but never run (connectors.md, decision 5).
  // `read` is the parent's view up to the fork point.
  function createdFor(read: StoredEvent[], branch: BranchPoint): EventData["thread.created"] {
    const root = eventsOfTypes(db, ["thread.created"], branch.chat)[0]!;
    const { model, effort, system, tools, provider, connectors, namedAgent } = root.data as EventData["thread.created"];
    const workspace = currentWorkspace([root, ...read]);
    const created: EventData["thread.created"] = { title: newThreadDefaults(deps).title, model, effort, system, branch };
    // Every kind of fork comes through here, so a branch, a side question and a
    // rewind fork all stay on their chat's provider.
    if (provider !== undefined) created.provider = provider;
    // A branch on an agent opens a new session, on the chat's named agent (#142).
    if (namedAgent !== undefined) created.namedAgent = namedAgent;
    if (workspace !== undefined) created.workspace = workspace;
    if (tools !== undefined) created.tools = tools;
    if (connectors !== undefined) created.connectors = connectors;
    return created;
  }

  // "Retry" starts the branch's reply; "Edit" returns your message's text for
  // you to change and send; "Branch from here" starts nothing.
  async function postBranch(req: Request & { params: { id: string } }): Promise<Response> {
    const from = req.params.id;
    const row = findThread.get(from);
    if (!row) return new Response("No such thread", { status: 404 });
    if (row.kind === "imported") return new Response(IMPORTED, { status: 409 });
    // A workflow's agents and run thread are the runner's (ultracode.md): the
    // owner steers the workflow from the chat it works for, so a branch starts there.
    if (row.parentBy === "workflow") {
      const parent = titleOf.get(row.parent!)?.title ?? "another chat";
      return new Response(`This thread works for "${parent}". Branch the chat it works for.`, { status: 409 });
    }
    const body = await readBody(req, branchBody);
    if (typeof body === "string") return badRequest(body);
    await untilChatReleased(row.chat);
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

    if (row.kind === "btw") return new Response(NOT_FROM_A_SIDE_QUESTION, { status: 409 });
    const tooDeep = depthRefusal(from);
    if (tooDeep) return new Response(tooDeep, { status: 409 });
    const point = forkPoint(view, body.at, body.how);
    if ("refused" in point) return badRequest(point.refused);

    const branch: BranchPoint = { chat: row.chat, from, ...point, how: body.how, clientId: body.clientId };
    const throughIndex = view.findIndex((event) => event.id === point.through);
    const thread = Bun.randomUUIDv7();
    const created = createdFor(view.slice(0, throughIndex + 1), branch);
    // Only the branch's folder counts: rewinding to a checkpoint the parent
    // took after moving elsewhere would undo the parent's work there. One
    // stored before chats could move is of the folder they never left.
    const files = filesSinceFork(view, point.through, created.workspace);
    const carried = agentName(created.provider) ? agentCarry(from, forkPrefix(view, point.after, point.through)) : undefined;
    const notes = carried ? [carried] : [];
    if (body.files === "rewind") {
      if (!files.checkpoint) return badRequest(files.changed ? MID_TURN : "No step after this point changed files, so there is nothing to rewind.");
      const refused = await forkRewinding(from, thread, created, notes, files.checkpoint, body.checkpointFiles ?? []);
      if (refused) return refused;
    } else {
      if (files.changed) notes.push({ text: FILES_NOTE });
      const events = appendAll.immediate(branchEvents(thread, created, notes));
      for (const event of events) deps.bus.publish({ type: "event", event });
    }
    const isRetry = body.how === "after" && at.type === "msg.user";
    if (isRetry) deps.replies.start(thread);
    return Response.json({ thread, draft });
  }

  // A side topic forks `from` after its last complete item, so it never
  // holds a step still running there, and starts answering at once.
  function startTopic(from: string, chat: string, topic: Topic): Response {
    const tooDeep = depthRefusal(from);
    if (tooDeep) return new Response(tooDeep, { status: 409 });
    const view = branchView((thread) => threadEvents(db, thread), from);
    const after = lastCompleteItem(view);
    if (after === null) return badRequest("Nothing to ask about yet. Send a message first.");
    const point = sideTopicPoint(view, after);
    if ("refused" in point) return badRequest(point.refused);
    const branch: BranchPoint = { chat, from, ...point, how: topic.how, clientId: topic.clientId };
    const throughIndex = view.findIndex((event) => event.id === point.through);
    const seen = view.slice(0, throughIndex + 1);
    if (topic.quote && !isQuotable(seen, topic.quote.event)) return badRequest(NOT_QUOTABLE);
    const created = createdFor(seen, branch);
    if (topic.how === "btw") created.kind = "btw";
    const thread = Bun.randomUUIDv7();
    for (const event of storeTopic.immediate(thread, created, topic)) deps.bus.publish({ type: "event", event });
    deps.replies.start(thread);
    return Response.json({ thread });
  }

  // /btw asks a question about this thread so far, answered beside it, and
  // /subtask gives a task to a branch that works beside it, with its tools.
  // Both work while the thread replies, and add nothing to its history.
  async function postSideTopic(req: Request & { params: { id: string } }, how: "btw" | "subtask"): Promise<Response> {
    const from = req.params.id;
    const row = findThread.get(from);
    if (!row) return new Response("No such thread", { status: 404 });
    if (row.kind === "imported") return new Response(IMPORTED, { status: 409 });
    const onAgent = agentRefusal(from);
    if (onAgent) return onAgent;
    const body = await readBody(req, btwBody);
    if (typeof body === "string") return badRequest(body);
    await untilChatReleased(row.chat);
    // A client retrying after a dropped response must not get a second topic.
    const earlier = findByClientId.get(row.chat, body.clientId);
    if (earlier) return Response.json({ thread: earlier.thread });
    if (row.kind === "btw") return new Response(NOT_FROM_A_SIDE_QUESTION, { status: 409 });
    // A subtask works on the whole chat, so it ignores a quote.
    const quote = how === "btw" ? body.quote : undefined;
    const topic = { how, text: body.text, clientId: body.clientId, quote };
    if (how === "subtask") return startTopic(from, row.chat, { ...topic, notes: [SUBTASK_NOTE] });
    // No await from here to the write, so no other side question starts between.
    const busy = answeringAtOnce(deps, row.chat);
    if (busy) return new Response(busy, { status: 409 });
    return startTopic(from, row.chat, { ...topic, notes: [SIDE_QUESTION_NOTE] });
  }

  // "Continue as a branch": an answered side question goes on as a branch
  // with its tools, forked after its last item, and is archived, since the
  // branch carries it on. With subtask, the branch is a subtask of main.
  async function postPromote(req: Request & { params: { id: string } }): Promise<Response> {
    const btw = req.params.id;
    const row = findThread.get(btw);
    if (!row) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, promoteBody);
    if (typeof body === "string") return badRequest(body);
    await untilChatReleased(row.chat);
    const earlier = findByClientId.get(row.chat, body.clientId);
    if (earlier) return Response.json({ thread: earlier.thread });
    if (row.kind !== "btw") return new Response("Only a side question can be continued as a branch.", { status: 409 });
    if (deps.replies.isRunning(btw)) return new Response("Wait for the answer, or stop it, before continuing it.", { status: 409 });
    // A subtask's how is what lets its result be sent back to main.
    const how = body.subtask ? "subtask" : "promote";
    const notes = body.subtask ? [PROMOTE_NOTE, SUBTASK_NOTE] : [PROMOTE_NOTE];
    // Read after the waits: the owner may have discarded or restored it meanwhile.
    const archive = findThread.get(btw)!.archived === 1 ? undefined : btw;
    return startTopic(btw, row.chat, { how, notes, text: body.text ?? "Go ahead.", clientId: body.clientId, archive });
  }

  // "Send result to main": the subtask's last reply goes to the thread it
  // works for as a message from another chat, which that thread takes in
  // when free and reads with read_message, as text no owner wrote: the
  // subtask may have read a hostile file. The click is the owner's approval.
  async function postSendResult(req: Request & { params: { id: string } }): Promise<Response> {
    const subtask = req.params.id;
    const row = findThread.get(subtask);
    if (!row) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, sendResultBody);
    if (typeof body === "string") return badRequest(body);
    await untilChatReleased(row.chat);
    // No await from here to the write, so a second click finds the first's message.
    const branch = branchOf(eventsOfTypes(db, ["thread.created"], subtask));
    if (branch?.how !== "subtask") return new Response("Only a subtask's result can be sent back.", { status: 409 });
    if (deps.replies.isRunning(subtask)) return new Response("Wait for the subtask to finish before sending its result.", { status: 409 });
    const textOf = (reply: EventData["msg.assistant"]) => replyText(reply.content);
    const replies = eventsOfTypes(db, ["msg.assistant"], subtask).map((event) => event.data as EventData["msg.assistant"]);
    const last = replies.findLast((reply) => textOf(reply) !== "");
    if (!last) return new Response("The subtask hasn't replied with any text yet.", { status: 409 });
    // A subtask continued from a side question works for the thread it was asked in.
    const parent = findThread.get(branch.from)!;
    const main = parent.kind === "btw" ? parent.branchFrom! : branch.from;
    // One result per execution, so a later execution's can still go.
    const call = `result-${last.executionId}`;
    const senders = eventsOfTypes(db, ["peer.pending"], main).map((event) => (event.data as PeerPending).from);
    const alreadySent = senders.some((from) => from.thread === subtask && from.call === call);
    if (alreadySent) return new Response("Already sent", { status: 409 });
    const chain = { thread: subtask, origin: last.executionId, originThread: subtask, hops: 0 };
    const sent = peers.forExecution(chain).deliverPeer({ target: main, kind: "send", text: textOf(last), call, approved: true });
    if (typeof sent === "string") return new Response(sent, { status: 409 });
    return Response.json({ message: sent.message });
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
    "/api/threads/:id/btw": { POST: guarded((req: Request & { params: { id: string } }) => postSideTopic(req, "btw")) },
    "/api/threads/:id/subtask": { POST: guarded((req: Request & { params: { id: string } }) => postSideTopic(req, "subtask")) },
    "/api/threads/:id/promote": { POST: guarded(postPromote) },
    "/api/threads/:id/send-result": { POST: guarded(postSendResult) },
    "/api/threads/:id/shared": { GET: guarded(getShared) },
  };
}
