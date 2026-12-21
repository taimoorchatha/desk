// /compact, its Stop and its Undo, and Continue in a new chat with a summary
// (docs/spec/compaction.md, decisions 5, 10, 11 and 15), as owner routes
// behind the guard. /compact, Undo and Continue run under reply.ts's hold, so
// no reply starts and the owner's new messages wait until it is stored;
// reply.ts stays the one owner of reply state. A chat's own settings
// (decision 17) take no hold, since they change when desk compacts, never a
// request. Every refusal is a 409 that says why in words the page can show as
// they are.
import { z } from "zod";
import { branchView } from "../branches/view.ts";
import { CHAT_SET, chatFacts } from "../compaction/chat.ts";
import { continueChat } from "../compaction/continue.ts";
import { flavoursOn } from "../compaction/flavours.ts";
import { summaryPrompt } from "../compaction/prompt.ts";
import { runCompaction } from "../compaction/run.ts";
import { readSettings } from "../settings/file.ts";
import { appendEvent, threadEvents } from "../store/events.ts";
import type { AppendInput, EventData, StoredEvent } from "../types.ts";
import { badRequest, type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";
import { settingsFile } from "./settings.ts";

type Server = { upgrade?: unknown };

// Anthropic takes at most 16,384 characters of compaction instructions, and
// desk's prompt goes before the owner's focus, so the focus gets the rest.
// The "What summaries should keep" setting can shrink that, so the route
// checks the whole prompt again once it has read the setting.
const INSTRUCTIONS_LIMIT = 16_384;
export const MAX_FOCUS_CHARS = INSTRUCTIONS_LIMIT - (summaryPrompt("x").length - "x".length);

const SHARE = "Pick a share from 10% to 90%, or leave it out to condense everything but the last reply.";

const compactBody = z.object({
  instructions: z.string().max(MAX_FOCUS_CHARS, `Keep the focus to ${MAX_FOCUS_CHARS} characters.`).optional(),
  percent: z.number().int(SHARE).min(10, SHARE).max(90, SHARE).optional(),
  clientId: z.string().min(1).max(200),
});

// An unknown flavour is accepted: it falls back to the summary at call time
// (decision 18), as settings.json's does.
const chatSetBody = z
  .object({ auto: z.boolean().optional(), flavour: z.string().min(1).max(100).optional() })
  .refine((body) => body.auto !== undefined || body.flavour !== undefined, "Say what to change: auto or flavour.");

const undoBody = z.object({ compaction: z.string().min(1).max(200) });

// desk writes a continuation's summary itself, so Anthropic's cap on
// instructions doesn't apply; the same focus limit keeps one rule for both.
const continueBody = z.strictObject({
  model: z.string().min(1).max(200).optional(),
  provider: z.string().min(1).max(50).optional(),
  workspace: z.string().min(1).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  instructions: z.string().max(MAX_FOCUS_CHARS, `Keep the focus to ${MAX_FOCUS_CHARS} characters.`).optional(),
  clientId: z.string().min(1).max(200),
});

const COMPACTING = "This chat is compacting. Try again when it ends.";
// reply.ts refuses a hold, without saying why, while another hold (a rewind,
// a folder move) is taken or desk is draining for a restart.
const BUSY = "This chat is busy with a rewind or a folder move, or desk is restarting. Try again in a moment.";

// ended settles once the hold is released, so Stop answers after it.
type Compacting = { controller: AbortController; ended: Promise<void> };
type Answer = { outcome: "compacted" | "failed"; share?: number; eventId: string };

const conflict = (text: string) => new Response(text, { status: 409 });

export function createCompactionRoutes(deps: HttpDeps) {
  const { db } = deps;
  const findThread = db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE id = ?");
  const compacting = new Map<string, Compacting>();
  // Each thread's newest answer, so a client retrying after a dropped
  // response gets it again rather than starting a second compaction.
  const answered = new Map<string, { clientId: string; answer: Answer }>();
  // The same for Continue in a new chat: the chat each thread's newest one made.
  const continued = new Map<string, { clientId: string; answer: unknown }>();
  // Threads with a summary being written now, the owner's or desk's own.
  const live = new Set<string>();
  deps.bus.subscribe((frame) => {
    if (frame.type !== "compaction.live") return;
    if (frame.state === "running") live.add(frame.thread);
    else live.delete(frame.thread);
  });

  // A branch compacts its own view: its inherited history, then its own events.
  const viewOf = (thread: string) => branchView((id) => threadEvents(db, id), thread);

  // In one transaction, published once it has committed, as reply.ts writes.
  function store(inputs: AppendInput[]): StoredEvent[] {
    const events = db.transaction(() => inputs.map((input) => appendEvent(db, deps.node, deps.clock, input))).immediate();
    for (const event of events) deps.bus.publish({ type: "event", event });
    return events;
  }

  // Takes reply.ts's hold, or says why it can't. The caller releases it.
  function holdRefusal(thread: string, replying: string): Response | undefined {
    if (compacting.has(thread)) return conflict(COMPACTING);
    if (deps.replies.hold(thread)) return undefined;
    return conflict(deps.replies.isRunning(thread) ? replying : BUSY);
  }

  // Answers once the compaction is stored, failed or stopped. The live
  // frames (compaction.live) show it running meanwhile.
  async function postCompact(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, compactBody);
    if (typeof body === "string") return badRequest(body);
    const earlier = answered.get(thread);
    if (earlier?.clientId === body.clientId) return Response.json(earlier.answer);
    const llm = deps.llm ?? deps.replies.llm;
    if (!llm) return new Response("This desk has no model connection for its routes, so it can't compact.", { status: 503 });
    // Read at call time, so a change to settings.json applies to the next /compact.
    const { settings } = readSettings(settingsFile(deps));
    const compactionSettings = settings.compaction;
    const overBy = summaryPrompt(body.instructions, compactionSettings?.instructions).length - INSTRUCTIONS_LIMIT;
    if (overBy > 0) {
      const room = (body.instructions?.trim().length ?? 0) - overBy;
      return badRequest(`With your "What summaries should keep" setting, keep the focus to ${room} characters.`);
    }
    const refused = holdRefusal(thread, "This chat is replying. Compact when the reply ends.");
    if (refused) return refused;

    const controller = new AbortController();
    const ended = Promise.withResolvers<void>();
    compacting.set(thread, { controller, ended: ended.promise });
    let stored: StoredEvent[] = [];
    const append = (...inputs: AppendInput[]) => void (stored = store(inputs));
    try {
      // The chat's own choice first, as automatic compaction reads it (decision 17).
      const flavour = chatFacts(viewOf(thread)).flavour ?? compactionSettings?.flavour;
      const run = { thread, by: "owner" as const, instructions: body.instructions, keep: compactionSettings?.instructions, percent: body.percent, flavour, signal: controller.signal };
      const flavours = flavoursOn(settings.disabledPackages);
      const result = await runCompaction({ llm, bus: deps.bus, append, eventsOf: viewOf, flavours }, run);
      if ("refused" in result) return conflict(result.refused);
      const answer: Answer = { ...result, eventId: stored.at(-1)!.id };
      answered.set(thread, { clientId: body.clientId, answer });
      return Response.json(answer);
    } catch (err) {
      // Stop: the runner wrote nothing.
      if (controller.signal.aborted) return Response.json({ outcome: "stopped" });
      throw err;
    } finally {
      compacting.delete(thread);
      deps.replies.release(thread);
      // A message from another chat (a send, an ask's answer) or a wake when
      // the owner stops typing found the thread held and wasn't taken in;
      // nothing else would take it, and a compaction can take minutes.
      deps.replies.wake(thread);
      ended.resolve();
    }
  }

  // Stop on the live row. Answers once the compaction has let go of the chat.
  // An automatic compaction runs inside a reply and aborts with the reply's
  // own signal, so Stop stops that reply, which ends it stopped.
  async function deleteCompact(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const running = compacting.get(thread);
    if (running) {
      running.controller.abort();
      await running.ended;
      return Response.json({ stopped: true });
    }
    const isAutomatic = live.has(thread) && deps.replies.isRunning(thread);
    if (!isAutomatic) return conflict("This chat isn't compacting.");
    await deps.replies.stop(thread);
    return Response.json({ stopped: true });
  }

  // From the next request on, the chat sends what it would have without
  // that compaction. Automatic compaction reads the Undo to pause itself.
  async function postUndo(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, undoBody);
    if (typeof body === "string") return badRequest(body);
    // No await from here to the write, so nothing lands between.
    const view = viewOf(thread);
    const target = view.find((event) => event.id === body.compaction && event.type === "context.compacted");
    if (!target) return new Response("No such compaction in this chat", { status: 404 });
    const isUndone = view.some((event) => event.type === "context.compaction_undone" && (event.data as EventData["context.compaction_undone"]).compaction === target.id);
    if (isUndone) return conflict("This compaction is already undone.");
    const refused = holdRefusal(thread, "This chat is replying. Undo when the reply ends.");
    if (refused) return refused;
    try {
      const [undone] = store([{ thread, type: "context.compaction_undone", data: { compaction: target.id } }]);
      return Response.json({ eventId: undone!.id });
    } finally {
      deps.replies.release(thread);
    }
  }

  // Takes no hold: it changes when desk compacts, never a request, so a chat
  // mid-reply picks it up at its next step. Only the owner's session gets
  // here; no tool, peer or model has a route to it (decision 17).
  async function postChatSet(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, chatSetBody);
    if (typeof body === "string") return badRequest(body);
    const [set] = store([{ thread, type: CHAT_SET, data: body }]);
    return Response.json({ eventId: set!.id });
  }

  // Holds the old chat while its summary is written, as /compact does, so
  // the summary covers all of it; Stop on /compact stops this too.
  async function postContinue(req: Request & { params: { id: string } }): Promise<Response> {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, continueBody);
    if (typeof body === "string") return badRequest(body);
    const earlier = continued.get(thread);
    if (earlier?.clientId === body.clientId) return Response.json(earlier.answer);
    const llm = deps.llm ?? deps.replies.llm;
    if (!llm) return new Response("This desk has no model connection for its routes, so it can't write a summary.", { status: 503 });
    const keep = readSettings(settingsFile(deps)).settings.compaction?.instructions;
    const refused = holdRefusal(thread, "This chat is replying. Continue it when the reply ends.");
    if (refused) return refused;

    const controller = new AbortController();
    const ended = Promise.withResolvers<void>();
    compacting.set(thread, { controller, ended: ended.promise });
    try {
      const { clientId, ...wanted } = body;
      const res = await continueChat(deps, llm, viewOf(thread), { ...wanted, thread, keep, signal: controller.signal });
      if (res.ok) continued.set(thread, { clientId, answer: await res.clone().json() });
      return res;
    } catch (err) {
      if (controller.signal.aborted) return Response.json({ outcome: "stopped" });
      throw err;
    } finally {
      compacting.delete(thread);
      deps.replies.release(thread);
      deps.replies.wake(thread);
      ended.resolve();
    }
  }

  function guarded<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return async (req: R, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  }

  return {
    "/api/threads/:id/compact": { POST: guarded(postCompact), DELETE: guarded(deleteCompact) },
    "/api/threads/:id/compact/undo": { POST: guarded(postUndo) },
    "/api/threads/:id/compaction": { POST: guarded(postChatSet) },
    "/api/threads/:id/continue": { POST: guarded(postContinue) },
  };
}
