// Listing threads, starting new ones (under another chat too), naming one
// from its first message, and the owner renaming one.
import { dirname } from "node:path";
import { z } from "zod";
import { agentStart, rememberedFile } from "../agents/remembered.ts";
import { isYoloOffered } from "../awareness/notes.ts";
import { modelFacts } from "../awareness/prompt.ts";
import { branchView } from "../branches/view.ts";
import { carryNote } from "../children/carry.ts";
import { defaultWhenDone } from "../children/triage.ts";
import { ANTHROPIC, providerOf } from "../llm/providers.ts";
import { loadLimits } from "../permissions/limits.ts";
import { YOLO_DEFAULTS } from "../permissions/rules.ts";
import { newChatYolo } from "./yolo.ts";
import { builtinSections, composeSystem } from "../prompt/sections.ts";
import { effortFor, readSettings } from "../settings/file.ts";
import { lastModelFile, listedPick, readLastModel, withLastModel, writeLastModel } from "../settings/last-model.ts";
import { appendEvent, listThreads, threadEvents } from "../store/events.ts";
import { descendants } from "../store/lineage.ts";
import { toApiTools } from "../tools/registry.ts";
import type { ChildOf, EventData } from "../types.ts";
import { checkFolder } from "../workspace/folder.ts";
import { badRequest, type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";
import { newThreadDefaults, newThreadTools, settingsFile } from "./settings.ts";
import { chooseStart, listModelsQuickly } from "./thread-provider.ts";

type Server = { upgrade?: unknown };

// As long as a title the peers seam shows (TITLE_LENGTH in src/peers/seam.ts).
const AUTO_TITLE_LENGTH = 80;

const effortLevel = z.enum(["low", "medium", "high", "xhigh", "max"]);


const newThreadBody = z.object({
  title: z.string().min(1).max(200).optional(),
  model: z.string().min(1).optional(),
  provider: z.string().min(1).max(50).optional(),
  effort: effortLevel.optional(),
  workspace: z.string().min(1).optional(),
  // The new-chat panel's switches: start this chat without project
  // instructions, or without saved memories (docs/spec/memory.md, decision 1).
  instructions: z.literal(false).optional(),
  memory: z.literal(false).optional(),
  // The chat this one starts under (docs/spec/child-chats.md, decision 2).
  parent: z.string().min(1).max(200).optional(),
  // The connectors the new-chat panel picked; absent, every one that is on
  // (docs/spec/connectors.md, decision 6).
  connectors: z.array(z.string().regex(/^[a-z0-9-]{1,20}$/)).max(50).optional(),
  // Also give the new chat the parent's conversation, as text (decision 10).
  carry: z.boolean().optional(),
  // A chat on an agent: the panel's picks among what the agent last offered, by option id.
  agentPicks: z.record(z.string().min(1).max(200), z.string().min(1).max(200)).optional(),
});

const renameBody = z.object({ title: z.string().trim().min(1).max(200) });
const archiveBody = z.object({ archived: z.boolean() });
// order: a reorder, which puts the chat between its neighbours; absent, a pin goes last.
const pinBody = z.object({ pinned: z.boolean(), order: z.number().finite().optional() });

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
  type ThreadRow = { title: string; archived: number; pinOrder: number | null; chat: string; kind: string | null };
  const findThread = deps.db.query<ThreadRow, [string]>("SELECT title, archived, pin_order AS pinOrder, chat, kind FROM threads WHERE id = ?");
  const lastPinOrder = deps.db.query<{ last: number | null }, []>("SELECT MAX(pin_order) AS last FROM threads");
  type ParentRow = { kind: string | null; parentBy: ChildOf["by"] | null; depth: number };
  const findParent = deps.db.query<ParentRow, [string]>("SELECT kind, parent_by AS parentBy, depth FROM threads WHERE id = ?");

  function append(thread: string, type: keyof EventData, data: unknown) {
    const event = appendEvent(deps.db, deps.node, deps.clock, { thread, type, data });
    deps.bus.publish({ type: "event", event });
  }

  function getThreads(): Response {
    const threads = listThreads(deps.db).map((t) => ({ ...t, running: deps.replies.isRunning(t.id) }));
    return Response.json(threads);
  }

  // The owner's own chat, placed under another: no budget, no inherited
  // rules, its own YOLO. Only depth limits it; the other caps brake models.
  function ownerChildOf(parent: string): ChildOf | Response {
    const row = findParent.get(parent);
    if (!row) return new Response("No such parent chat", { status: 404 });
    const isChat = row.kind === null || row.kind === "chat";
    // A workflow's agents are the runner's: the owner can't write in them, so nor under them.
    const isWorkflowAgent = row.parentBy === "workflow";
    if (!isChat || isWorkflowAgent) return new Response("A new chat can only start under a chat.", { status: 409 });
    const { maxDepth } = loadLimits().limits.children;
    const depth = row.depth + 1;
    if (depth > maxDepth) return new Response(`Chats nest at most ${maxDepth} deep. Start this one under a chat higher up.`, { status: 409 });
    return { thread: parent, by: "owner", depth };
  }

  // The parent's conversation as text, for a chat started under it with carry.
  function carriedFrom(parent: string, contextWindow: number | undefined): EventData["msg.system"] | undefined {
    const view = branchView((id) => threadEvents(deps.db, id), parent);
    return carryNote(view, { thread: parent, title: findThread.get(parent)!.title, contextWindow });
  }

  // The owner's settings give what the body leaves out.
  async function postThread(req: Request): Promise<Response> {
    const body = await readBody(req, newThreadBody);
    if (typeof body === "string") return badRequest(body);
    const parent = body.parent === undefined ? undefined : ownerChildOf(body.parent);
    if (parent instanceof Response) return parent;
    if (body.carry && !parent) return badRequest("Only a chat started under another can carry its conversation.");
    const fromSettings = newThreadDefaults(deps);
    const checked = checkFolder(body.workspace ?? fromSettings.workspace);
    if ("problem" in checked) return badRequest(checked.problem);
    const workspace = checked.folder;
    // Only a choice that names no other provider skips the list: the default
    // model on a default provider that is Anthropic. Any other model may be an
    // endpoint's, and its chat must not be pinned to Anthropic by a guess.
    const isDefaultOnAnthropic = body.model === fromSettings.model && providerOf({ provider: fromSettings.provider }) === ANTHROPIC;
    // A carried transcript is capped by the model's window, which only the list knows.
    const isSettled = body.model && body.effort && body.provider === undefined && isDefaultOnAnthropic && !body.carry;
    const listed = isSettled ? undefined : await listModelsQuickly(deps.models);
    const lastFile = lastModelFile(settingsFile(deps));
    const defaults = withLastModel(fromSettings, listedPick(readLastModel(lastFile), listed));
    const start = chooseStart(listed, body, defaults);
    if ("problem" in start) return badRequest(start.problem);
    const { model } = start;
    const info = listed?.find((each) => each.id === model && providerOf(each) === (start.provider ?? ANTHROPIC));
    const thread = Bun.randomUUIDv7();
    // Composed once here, so the chat's requests read it back unchanged.
    const settings = readSettings(settingsFile(deps)).settings;
    const facts = { ...modelFacts(start.provider ?? ANTHROPIC, model, listed, settings), workspace };
    // serve.ts passes the owner's yolo section; tests without one get the defaults, as the reply loop does.
    const isYoloOn = isYoloOffered(deps.yoloSetting ?? (() => YOLO_DEFAULTS));
    const options = { instructions: body.instructions, memory: body.memory };
    const dataDir = dirname(settingsFile(deps));
    const sectionInput = { facts, settings, workspace, options, ownerSystem: defaults.system, isYoloOn, dataDir, db: deps.db, provider: start.provider };
    const composed = composeSystem(builtinSections, sectionInput);
    const forChat = newThreadTools(deps, body.connectors, options);
    const data: EventData["thread.created"] = {
      // First, so a source's pins never replace a field desk sets.
      ...forChat.pinned,
      title: body.title ?? defaults.title,
      model,
      effort: body.effort ?? effortFor(defaults, model, info?.efforts),
      system: composed.system,
      workspace,
      // Pinned for the thread's life: changing tools mid-thread would change its history.
      tools: toApiTools(forChat.tools),
      ...composed.pinned,
    };
    if (start.provider) data.provider = start.provider;
    if (parent) data.parent = parent;
    const agentPicked = agentStart(rememberedFile(settingsFile(deps)), start.provider, body.agentPicks);
    if (typeof agentPicked === "string") return badRequest(agentPicked);
    // Stored before the owner's first message, so it goes out right after it.
    const carried = body.carry ? carriedFrom(parent!.thread, info?.contextWindow) : undefined;
    const startsYolo = newChatYolo(deps, data);
    const store = () => [
      appendEvent(deps.db, deps.node, deps.clock, { thread, type: "thread.created", data }),
      ...defaultWhenDone(thread, settings).map((input) => appendEvent(deps.db, deps.node, deps.clock, input)),
      ...(carried ? [appendEvent(deps.db, deps.node, deps.clock, { thread, type: "msg.system", data: carried })] : []),
      ...agentPicked.map((input) => appendEvent(deps.db, deps.node, deps.clock, { thread, ...input })),
      ...(startsYolo ? [appendEvent(deps.db, deps.node, deps.clock, { thread, type: "perm.mode_changed", data: startsYolo })] : []),
    ];
    for (const event of deps.db.transaction(store).immediate()) deps.bus.publish({ type: "event", event });
    // A model named in the body is the owner's pick in the New thread panel;
    // one click names none, so it leaves the last pick as it was.
    if (body.model) writeLastModel(lastFile, start);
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

  // Only a chat is pinned: a branch is a view of its chat, and a side question
  // is not listed. Archiving unpins, so an archived chat is restored first.
  // The same order again changes nothing.
  async function postPin(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, pinBody);
    if (typeof body === "string") return badRequest(body);
    // Read after the body arrives, as in postRename.
    const current = findThread.get(thread)!;
    const isChat = current.chat === thread && current.kind !== "btw";
    if (body.pinned && !isChat) return new Response("Only a chat can be pinned", { status: 409 });
    if (body.pinned && current.archived === 1) return new Response("Restore this chat before pinning it", { status: 409 });
    const order = body.order ?? (lastPinOrder.get()!.last ?? 0) + 1;
    const isUnchanged = body.pinned ? current.pinOrder === order : current.pinOrder === null;
    if (isUnchanged) return Response.json({ ok: true });
    append(thread, "thread.pinned", body.pinned ? { pinned: true, order } : { pinned: false });
    return Response.json({ ok: true });
  }

  const chatBranches = deps.db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE chat = ? AND id != chat");

  // Whether archiving `chat` archived `below`: the cascade appends the chat's
  // thread.archived first and those below it after, in one transaction. So
  // whatever the owner had put away before, on its own, stays put away.
  const lastArchived = deps.db.query<{ cursor: number | null }, [string]>("SELECT MAX(cursor) AS cursor FROM events WHERE type = 'thread.archived' AND thread = ?");
  function wasArchivedWith(chat: string, below: string): boolean {
    const isChatArchived = findThread.get(chat)!.archived === 1;
    if (!isChatArchived) return false;
    // An archived chat's latest thread.archived is the one that archived it.
    return (lastArchived.get(below)!.cursor ?? 0) > lastArchived.get(chat)!.cursor!;
  }

  // Archiving is refused while the thread replies, so nothing out of sight is
  // working; restoring never is. The chats under it go with it, in one
  // transaction, and restoring brings back those that went
  // (docs/spec/child-chats.md, decision 9); a chat under another can still
  // be archived alone.
  // AB has no function to release a chat's claims or withdraw its waiting
  // messages yet; claims lapse 10 minutes after the last reply anyway.
  async function postArchive(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, archiveBody);
    if (typeof body === "string") return badRequest(body);
    const archivesRunning = body.archived && deps.replies.isRunning(thread);
    if (archivesRunning) return new Response("Stop the reply before archiving this thread", { status: 409 });
    // Read after the body arrives, as in postRename. A chat's branches and
    // side questions are hidden with it, so the chats started in them count
    // as under it too. A branch has none of its own: its chat is another.
    const ownBranches = chatBranches.all(thread).map((row) => row.id);
    const below = [thread, ...ownBranches].flatMap((id) => descendants(deps.db, id));
    const archivesRunningChild = body.archived && below.some((child) => deps.replies.isRunning(child));
    if (archivesRunningChild) return new Response("Stop the chats running under this one before archiving it", { status: 409 });
    const cascade = body.archived ? below : below.filter((id) => wasArchivedWith(thread, id));
    const changing = [thread, ...cascade].filter((id) => (findThread.get(id)!.archived === 1) !== body.archived);
    // A chat that is put away leaves Pinned, and a restore does not bring it back.
    const store = () =>
      changing.flatMap((id) => {
        const archivedEvent = { thread: id, type: "thread.archived" as const, data: { archived: body.archived } };
        const leavesPinned = body.archived && findThread.get(id)!.pinOrder !== null;
        if (!leavesPinned) return [appendEvent(deps.db, deps.node, deps.clock, archivedEvent)];
        const unpinned = { thread: id, type: "thread.pinned" as const, data: { pinned: false } };
        return [appendEvent(deps.db, deps.node, deps.clock, unpinned), appendEvent(deps.db, deps.node, deps.clock, archivedEvent)];
      });
    for (const event of deps.db.transaction(store).immediate()) deps.bus.publish({ type: "event", event });
    return Response.json({ ok: true });
  }

  function guarded<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return async (req: R, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  }
  return {
    "/api/threads": { GET: guarded(getThreads), POST: guarded(postThread) },
    "/api/threads/:id/rename": { POST: guarded(postRename) },
    "/api/threads/:id/archive": { POST: guarded(postArchive) },
    "/api/threads/:id/pin": { POST: guarded(postPin) },
  };
}
