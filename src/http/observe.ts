// Observational memory's routes (docs/spec/observational-memory.md, decisions
// 8, 10 and 11), owner-only behind the guard. The observations route reads
// the chat's events and writes nothing: the Observations panel and the
// meter's menu show what it answers as plain text, and the redaction card
// asks it what may quote a message before it offers to redact those too.
// The suggested routes list the lines the observer marked lasting, and keep
// or dismiss one; a new pass in a folder whose switch is on saves its lines
// at once, unreviewed (suggest.ts, which asks consent.ts).
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { branchView } from "../branches/view.ts";
import { chatFacts } from "../compaction/chat.ts";
import { findFlavour, flavoursOn } from "../compaction/flavours.ts";
import { threadOrder } from "../loop/order.ts";
import { conversationOrder } from "../loop/request.ts";
import { OBSERVATIONAL, OBSERVE_PACKAGE, rawStretch } from "../observe/background.ts";
import type { ObserveEventData } from "../observe/events.ts";
import { logText, observationLog, scrubSecrets } from "../observe/log.ts";
import { DATED_LINE, observerFailing } from "../observe/observe.ts";
import { dismissSuggestion, keepableLines, keepSuggestion, listSuggestions, saveUnasked, type Suggestion } from "../observe/suggest.ts";
import { readSettings } from "../settings/file.ts";
import { threadEvents, threadWorkspace } from "../store/events.ts";
import type { EventData, StoredEvent } from "../types.ts";
import { sharedBy } from "./branches.ts";
import { badRequest, type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";
import { settingsFile } from "./settings.ts";

type Server = { upgrade?: unknown };
type Observed = ObserveEventData["om.observed"];
type Reflected = ObserveEventData["om.reflected"];

const CONDENSE_AT = 60_000;
const CHARS_PER_TOKEN = 3.5;

const query = z.object({ event: z.string().min(1).max(200).optional() });
const pickBody = z.object({ observed: z.string().min(1).max(200), line: z.number().int().min(1).max(100_000) });
const folderPath = z.string().min(1).max(4096).refine(isAbsolute, "a folder must be an absolute path");
const keepBody = pickBody.extend({ scope: z.union([z.literal("owner"), z.object({ folder: folderPath })]), text: z.string().optional() });

// An event that may quote a message, named so the page can redact it where it
// is stored: a branch's inherited passes live in the chat they came from.
type Quoting = { id: string; thread: string; type: string };

// The passes whose range holds the message, the reflections built on any of
// them, and every condensed text that covers the message. None of
// them already redacted. A tool's command sits with its result in the
// conversation; a title or anything outside the conversation is never read
// by the observer, so nothing quotes it.
export function quotingOf(view: StoredEvent[], target: StoredEvent): Quoting[] {
  const order = conversationOrder(view);
  const position = new Map(order.map((item, index) => [item.id, index]));
  let at = position.get(target.id);
  if (at === undefined && target.type === "tool.started") {
    const callId = (target.data as EventData["tool.started"]).callId;
    const result = order.find((item) => item.type === "tool.ended" && (item.data as EventData["tool.ended"]).callId === callId);
    at = result ? position.get(result.id) : undefined;
  }
  if (at === undefined) return [];
  const held = at;

  const redacted = new Set(view.filter((event) => event.type === "event.redacted").map((event) => (event.data as EventData["event.redacted"]).target));
  const live = view.filter((event) => !redacted.has(event.id));
  const throughAt = (pass: StoredEvent) => position.get((pass.data as Observed).through);
  const fromAt = (pass: StoredEvent) => {
    const { from } = pass.data as Observed;
    return from === null ? -1 : (position.get(from) ?? -1);
  };
  const holds = (pass: StoredEvent) => {
    const through = throughAt(pass);
    return through !== undefined && fromAt(pass) < held && held <= through;
  };
  const passes = live.filter((event) => event.type === "om.observed" && holds(event));

  // A reflection rewrote every pass up to the one it names, so it may quote
  // the message once that pass reaches it.
  const passById = new Map(view.filter((event) => event.type === "om.observed").map((pass) => [pass.id, pass]));
  const reflections = live.filter((event) => {
    if (event.type !== "om.reflected") return false;
    const named = passById.get((event.data as Reflected).through);
    const reach = named ? throughAt(named) : undefined;
    return reach !== undefined && reach >= held;
  });

  // Every condense point that covers the message, not only the one in force:
  // redacting that one brings back the next older one, which may quote it too.
  // An undone one counts as well, because its divider still shows its text.
  const condensed = live.filter((event) => {
    if (event.type !== "context.compacted") return false;
    const cutAt = position.get((event.data as EventData["context.compacted"]).through);
    return cutAt !== undefined && cutAt >= held;
  });

  return [...passes, ...reflections, ...condensed].map((event) => ({ id: event.id, thread: event.thread, type: event.type }));
}

export function createObserveRoutes(deps: HttpDeps) {
  const { db } = deps;
  const findThread = db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE id = ?");
  const viewOf = (thread: string) => threadOrder(branchView((id) => threadEvents(db, id), thread));
  const titleOf = db.query<{ title: string }, [string]>("SELECT title FROM threads WHERE id = ?");
  // Beside settings.json, as the memory routes find it, so a test's temp home holds both.
  const permissionsFile = () => join(dirname(settingsFile(deps)), "permissions.json");
  const promoteOf = () => readSettings(settingsFile(deps)).settings.observational?.promote ?? "ask";

  // The folder switch's save, after the pass is stored and published, so a
  // failure here never reaches the observer that appended it.
  deps.bus.subscribe((frame) => {
    if (frame.type !== "event" || frame.event.type !== "om.observed") return;
    const pass = frame.event;
    setTimeout(() => {
      try {
        const settings = readSettings(settingsFile(deps)).settings;
        const isSuggestingOff = settings.observational?.promote === "never";
        // A pass in flight when the package was turned off still lands; its lines aren't saved.
        const isPackageOff = (settings.disabledPackages ?? []).includes(OBSERVE_PACKAGE);
        if (isSuggestingOff || isPackageOff) return;
        for (const saved of saveUnasked(db, deps.node, deps.clock, permissionsFile(), pass)) deps.bus.publish({ type: "event", event: saved });
      } catch (err) {
        console.error("desk: saving a suggested memory under the folder switch failed", err);
      }
    }, 0);
  });

  // The log as the panel shows it, its size, how far the observer is behind,
  // when the chat condenses, and why the observer is failing, if it is.
  function getObservations(req: Request & { params: { id: string } }): Response {
    const thread = req.params.id;
    if (!findThread.get(thread)) return new Response("No such thread", { status: 404 });
    const asked = query.safeParse(Object.fromEntries(new URL(req.url).searchParams));
    if (!asked.success) return badRequest(z.prettifyError(asked.error));
    const view = viewOf(thread);

    if (asked.data.event !== undefined) {
      const eventId = asked.data.event;
      if (!view.some((event) => event.id === eventId)) return new Response("No such event in this chat", { status: 404 });
      // The card redacts the message in every branch that holds it, so each
      // of them is asked: a parent's pass stored after a fork, or one whose
      // end a branch cut, is in the parent's view only, and a branch's own
      // pass in the branch's only. The same inherited note shows in several.
      const others = sharedBy(db, thread, eventId).filter((holder) => holder.id !== thread);
      const views = [view, ...others.map((holder) => viewOf(holder.id))];
      const quoting = new Map<string, Quoting>();
      for (const each of views) {
        const target = each.find((event) => event.id === eventId)!;
        for (const found of quotingOf(each, target)) quoting.set(found.id, found);
      }
      return Response.json({ quoting: [...quoting.values()] });
    }

    const settings = readSettings(settingsFile(deps)).settings;
    const chosen = chatFacts(view).flavour ?? settings.compaction?.flavour;
    const on = findFlavour(chosen, flavoursOn(settings.disabledPackages)).id === OBSERVATIONAL;
    const text = scrubSecrets(logText(observationLog(view)));
    const observations = text.split("\n").filter((line) => DATED_LINE.test(line)).length;

    const stretch = rawStretch(view);
    const newest = stretch.passes.at(-1);
    const from = newest ? (newest.data as Observed).through : stretch.start;
    const reached = stretch.newestEnd === undefined ? 0 : (stretch.sizeAt(stretch.newestEnd) ?? 0) - (stretch.sizeAt(from) ?? 0);

    // The run of failures since the newest pass or condense point, oldest first.
    const failures: { what: string; reason: string }[] = [];
    for (let i = view.length - 1; i >= 0; i--) {
      const event = view[i]!;
      if (event.type === "om.observed" || event.type === "context.compacted") break;
      if (event.type !== "om.failed") continue;
      const { what, reason } = event.data as ObserveEventData["om.failed"];
      failures.unshift({ what, reason });
    }
    const failing = observerFailing(view);
    const keepable = keepableLines(db, view);
    const suggested = promoteOf() === "never" ? 0 : keepable.filter((line) => !line.dismissed).length;
    const folder = threadWorkspace(db, thread);

    return Response.json({
      on,
      text,
      observations,
      tokens: Math.ceil(text.length / CHARS_PER_TOKEN),
      unobserved: Math.max(0, reached),
      condenseAt: settings.observational?.condenseAt ?? CONDENSE_AT,
      failures,
      ...(failing === undefined ? {} : { failing }),
      keepable,
      suggested,
      ...(folder === undefined ? {} : { folder }),
    });
  }

  // Waiting suggestions, grouped by the chat whose pass wrote them, newest
  // chat first, and in each the owner's own words first.
  function getSuggested(): Response {
    const promote = promoteOf();
    if (promote === "never") return Response.json({ promote, chats: [] });
    const byChat = new Map<string, Suggestion[]>();
    for (const suggestion of listSuggestions(db)) {
      if (!byChat.has(suggestion.thread)) byChat.set(suggestion.thread, []);
      byChat.get(suggestion.thread)!.push(suggestion);
    }
    const ownersFirst = (a: Suggestion, b: Suggestion) => Number(b.tag === "owner") - Number(a.tag === "owner");
    const chats = [...byChat].map(([thread, suggestions]) => {
      const folder = threadWorkspace(db, thread);
      const title = titleOf.get(thread)?.title ?? thread;
      return { thread, title, ...(folder === undefined ? {} : { folder }), suggestions: suggestions.sort(ownersFirst) };
    });
    const newestAt = (chat: { suggestions: Suggestion[] }) => chat.suggestions.reduce((newest, each) => (each.at > newest ? each.at : newest), "");
    chats.sort((a, b) => newestAt(b).localeCompare(newestAt(a)));
    return Response.json({ promote, chats });
  }

  async function postKeep(req: Request): Promise<Response> {
    const body = await readBody(req, keepBody);
    if (typeof body === "string") return badRequest(body);
    const result = keepSuggestion(db, deps.node, deps.clock, body);
    if ("refused" in result) return new Response(result.refused, { status: 409 });
    deps.bus.publish({ type: "event", event: result.event });
    return Response.json(result.memory);
  }

  async function postDismiss(req: Request): Promise<Response> {
    const body = await readBody(req, pickBody);
    if (typeof body === "string") return badRequest(body);
    const result = dismissSuggestion(db, deps.node, deps.clock, body);
    if ("refused" in result) return new Response(result.refused, { status: 409 });
    deps.bus.publish({ type: "event", event: result.event });
    return Response.json({ ok: true });
  }

  function guarded<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return async (req: R, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  }

  return {
    "/api/threads/:id/observations": { GET: guarded(getObservations) },
    "/api/memory/suggested": { GET: guarded(getSuggested) },
    "/api/memory/suggested/keep": { POST: guarded(postKeep) },
    "/api/memory/suggested/dismiss": { POST: guarded(postDismiss) },
  };
}
