// The owner's routes for saved memories (docs/spec/memory.md, "Routes", as
// observational-memory.md decision 9 keeps them): the list, the owner's own
// changes, Delete for good, Tell them, and the per-folder switch that lets
// chats save without asking. Every write goes through src/memory/store.ts,
// which checks what a memory may hold. Behind the guard, so only the owner's
// signed-in page reaches them: no tool, command, peer or model can.
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { branchView } from "../branches/view.ts";
import { MEMORY_THREAD } from "../memory/events.ts";
import { editMemory, forgetMemory, listMemories, type Memory, type MemoryResult, restoreMemory, reviewMemory, saveMemory } from "../memory/store.ts";
import { writePermissions } from "../permissions/file.ts";
import { loadMemorySwitch } from "../permissions/memory.ts";
import { appendEvent, eventsOfTypes, threadEvents } from "../store/events.ts";
import { redact } from "../store/redact.ts";
import { realish } from "../tools/paths.ts";
import type { EventData } from "../types.ts";
import { badRequest, type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";
import { settingsFile } from "./settings.ts";

type Server = { upgrade?: unknown };
type MemoryRequest = Request & { params: { id: string } };

const folderPath = z.string().min(1).max(4096).refine(isAbsolute, "a folder must be an absolute path");
const scopeBody = z.union([z.literal("owner"), z.object({ folder: folderPath })]);
const addBody = z.object({ text: z.string(), scope: scopeBody });
const editBody = z.object({ text: z.string() });
const switchBody = z.object({ folder: folderPath, on: z.boolean() });

const MEMORY_TYPES = ["memory.saved", "memory.edited", "memory.reviewed", "memory.forgotten", "memory.restored"];
const PURGE_REASON = "Deleted for good in Settings → Memory";

export function createMemoryRoutes(deps: HttpDeps) {
  const { db } = deps;

  // Every change is published as it is appended: an open tab keeps its own
  // copy of the memory thread, and a reconnect replays only from its cursor.
  function answer(result: MemoryResult): Response {
    if ("refused" in result) return new Response(result.refused, { status: 409 });
    deps.bus.publish({ type: "event", event: result.event });
    return Response.json(result.memory);
  }

  // Beside settings.json, as the connectors' routes find it, so a test's temp home holds both.
  const permissionsFile = () => join(dirname(settingsFile(deps)), "permissions.json");

  // A memory's own events, in log order. Their data keeps the id after a redaction.
  function eventsOf(id: string) {
    return eventsOfTypes(db, MEMORY_TYPES, MEMORY_THREAD).filter((event) => (event.data as { id: string }).id === id);
  }

  // Deleted for good: its first save was redacted. It is gone from every list,
  // and nothing may bring back its blanked text.
  function purgedIds(): Set<string> {
    const redacted = new Set(eventsOfTypes(db, ["event.redacted"], MEMORY_THREAD).map((event) => (event.data as EventData["event.redacted"]).target));
    const saves = eventsOfTypes(db, ["memory.saved"], MEMORY_THREAD);
    return new Set(saves.filter((event) => redacted.has(event.id)).map((event) => (event.data as { id: string }).id));
  }

  function findMemory(id: string): Memory | undefined {
    if (purgedIds().has(id)) return undefined;
    return listMemories(db).find((memory) => memory.id === id);
  }

  // Running, or held by a rewind, a folder move or /compact. reply.ts says
  // so only by refusing a hold, so this takes one and gives it straight back.
  function isBusy(thread: string): boolean {
    if (!deps.replies.hold(thread)) return true;
    deps.replies.release(thread);
    return false;
  }

  // Chats whose system prompt pinned each memory (thread.created.memory.ids),
  // in the order they started. Read when Settings opens, but synchronously, so
  // it blocks every chat while it runs: SQLite pulls out just the ids, since
  // each thread.created also holds a system prompt and tools of about 29 KB.
  const pinsOfChats = db.query<{ chat: string; title: string; ids: string }, []>(
    `SELECT events.thread AS chat, threads.title AS title, json_extract(events.raw, '$.data.memory.ids') AS ids
     FROM events JOIN threads ON threads.id = events.thread
     WHERE events.type = 'thread.created' AND json_extract(events.raw, '$.data.memory.ids') IS NOT NULL ORDER BY events.cursor`,
  );
  type PinningChat = { id: string; title: string };
  function pinnedChats(): Map<string, PinningChat[]> {
    const byMemory = new Map<string, PinningChat[]>();
    for (const row of pinsOfChats.all()) {
      for (const id of JSON.parse(row.ids) as string[]) {
        const chats = byMemory.get(id) ?? [];
        chats.push({ id: row.chat, title: row.title });
        byMemory.set(id, chats);
      }
    }
    return byMemory;
  }

  function getMemories(): Response {
    const purged = purgedIds();
    const pinned = pinnedChats();
    const memories = listMemories(db)
      .filter((memory) => !purged.has(memory.id))
      .map((memory) => ({ ...memory, chats: pinned.get(memory.id) ?? [] }));
    return Response.json({ memories, ...loadMemorySwitch(permissionsFile()) });
  }

  async function postMemory(req: Request): Promise<Response> {
    const body = await readBody(req, addBody);
    if (typeof body === "string") return badRequest(body);
    return answer(saveMemory(db, deps.node, deps.clock, { text: body.text, scope: body.scope, by: { owner: true }, reviewed: true }));
  }

  // One route per change to one memory; each 404s an id that isn't listed.
  function change(run: (id: string, req: Request) => Promise<Response> | Response) {
    return async (req: MemoryRequest): Promise<Response> => {
      if (!findMemory(req.params.id)) return new Response(`No memory has the id ${req.params.id}.`, { status: 404 });
      return run(req.params.id, req);
    };
  }

  async function postEdit(id: string, req: Request): Promise<Response> {
    const body = await readBody(req, editBody);
    if (typeof body === "string") return badRequest(body);
    return answer(editMemory(db, deps.node, deps.clock, id, body.text));
  }

  // Delete for good: forgotten first, so no chat recalls it, then every one of
  // its events redacted (M3's one exception to append-only history). Chats
  // whose system prompt pinned it keep that line; the list names them.
  // Every appended event is published: an open tab blanks its copy of the
  // memory's text only when the event.redacted reaches it live.
  function postPurge(id: string): Response {
    if (!findMemory(id)!.forgotten) answer(forgetMemory(db, deps.node, deps.clock, id, "owner"));
    // No copies: a memory's text reaches chats only as their pinned index.
    for (const event of eventsOf(id)) {
      for (const redaction of redact(db, deps.node, deps.clock, event, PURGE_REASON, [])) deps.bus.publish({ type: "event", event: redaction });
    }
    return Response.json({ ok: true });
  }

  // Every thread of a chat, root first: Edit, Retry, Branch from here and
  // /subtask each fork one whose system prompt is the root's, pinned line included.
  const threadsOfChat = db.query<{ id: string; branchFrom: string | null }, [string]>(
    "SELECT id, branch_from AS branchFrom FROM threads WHERE chat = ? ORDER BY rowid",
  );

  // Tell them: one shown note in each thread of each chat that pinned a
  // forgotten memory. It starts no reply; an idle thread reads it with its
  // next message. Only while none of them runs, so no note lands inside a
  // reply, and never twice in one thread's view, so a double click, a retry
  // or a branch forked after the note adds nothing.
  function postTell(id: string): Response {
    if (!findMemory(id)!.forgotten) return new Response("Forget this memory before telling the chats that started with it.", { status: 409 });
    const chats = (pinnedChats().get(id) ?? []).map((chat) => chat.id);
    const threads = chats.flatMap((chat) => threadsOfChat.all(chat));
    const isAnyBusy = threads.some((thread) => isBusy(thread.id));
    if (isAnyBusy) return new Response("Wait for the replies in the chats that started with this memory to end.", { status: 409 });
    const text = `The owner forgot the memory ${id}; don't rely on it.`;
    const notTold = threads.filter((thread) => {
      // A root's view is its own events; only a branch inherits from another thread.
      const isRoot = thread.branchFrom === null;
      const view = isRoot ? eventsOfTypes(db, ["msg.system"], thread.id) : branchView((each) => threadEvents(db, each), thread.id);
      return !view.some((event) => event.type === "msg.system" && (event.data as EventData["msg.system"]).text === text);
    });
    for (const thread of notTold) {
      const event = appendEvent(db, deps.node, deps.clock, { thread: thread.id, type: "msg.system", data: { text, shown: true } });
      deps.bus.publish({ type: "event", event });
    }
    return Response.json({ told: notTold.map((thread) => thread.id) });
  }

  // "Let chats here save memories without asking": the owner's guard-rail
  // switch for one folder, by the real path consent.ts compares. Written
  // through the owner's permissions.json writer, which keeps a version first.
  async function postWithoutAsking(req: Request): Promise<Response> {
    const body = await readBody(req, switchBody);
    if (typeof body === "string") return badRequest(body);
    // A section desk can't read lists no folder, so writing over it could
    // turn on folders the owner never saw listed.
    const now = loadMemorySwitch(permissionsFile());
    if (now.problem) return new Response(`Fix permissions.json first: ${now.problem}`, { status: 409 });
    // Never through a link: a chat can swap a folder for one, and following it
    // would turn the switch on for a folder the owner never named.
    const real = realish(body.folder);
    const isLink = real !== body.folder;
    if (body.on && isLink) return new Response(`${body.folder} is now a link to ${real}; desk won't follow it.`, { status: 409 });
    // Off removes the path the owner named, as listed, and where it leads now.
    const others = now.saveWithoutAsking.filter((listed) => listed !== body.folder && listed !== real);
    const saveWithoutAsking = body.on ? [...others, body.folder] : others;
    try {
      writePermissions(permissionsFile(), (owner) => ({ ...owner, memory: { ...owner.memory, saveWithoutAsking } }));
    } catch (err) {
      return new Response(err instanceof Error ? err.message : String(err), { status: 409 });
    }
    return Response.json(loadMemorySwitch(permissionsFile()));
  }

  function guarded<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return async (req: R, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  }

  return {
    "/api/memory": { GET: guarded(getMemories), POST: guarded(postMemory) },
    "/api/memory/without-asking": { POST: guarded(postWithoutAsking) },
    "/api/memory/:id/edit": { POST: guarded(change(postEdit)) },
    "/api/memory/:id/review": { POST: guarded(change((id) => answer(reviewMemory(db, deps.node, deps.clock, id)))) },
    "/api/memory/:id/forget": { POST: guarded(change((id) => answer(forgetMemory(db, deps.node, deps.clock, id, "owner")))) },
    "/api/memory/:id/restore": { POST: guarded(change((id) => answer(restoreMemory(db, deps.node, deps.clock, id)))) },
    "/api/memory/:id/purge": { POST: guarded(change(postPurge)) },
    "/api/memory/:id/tell": { POST: guarded(change(postTell)) },
  };
}
