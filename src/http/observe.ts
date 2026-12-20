// Observational memory's route (docs/spec/observational-memory.md, decisions
// 8 and 11), owner-only behind the guard. It reads the chat's events and
// writes nothing: the Observations panel and the meter's menu show what it
// answers as plain text, and the redaction card asks it what may quote a
// message before it offers to redact those too.
import { z } from "zod";
import { branchView } from "../branches/view.ts";
import { chatFacts } from "../compaction/chat.ts";
import { findFlavour } from "../compaction/flavours.ts";
import { threadOrder } from "../loop/order.ts";
import { conversationOrder } from "../loop/request.ts";
import { OBSERVATIONAL, rawStretch } from "../observe/background.ts";
import type { ObserveEventData } from "../observe/events.ts";
import { logText, observationLog, scrubSecrets } from "../observe/log.ts";
import { DATED_LINE, observerFailing } from "../observe/observe.ts";
import { readSettings } from "../settings/file.ts";
import { threadEvents } from "../store/events.ts";
import type { EventData, StoredEvent } from "../types.ts";
import { sharedBy } from "./branches.ts";
import { badRequest, type HttpDeps, withSecurityHeaders } from "./routes.ts";
import { settingsFile } from "./settings.ts";

type Server = { upgrade?: unknown };
type Observed = ObserveEventData["om.observed"];
type Reflected = ObserveEventData["om.reflected"];

const CONDENSE_AT = 60_000;
const CHARS_PER_TOKEN = 3.5;

const query = z.object({ event: z.string().min(1).max(200).optional() });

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
    const on = findFlavour(chosen).id === OBSERVATIONAL;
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

    return Response.json({
      on,
      text,
      observations,
      tokens: Math.ceil(text.length / CHARS_PER_TOKEN),
      unobserved: Math.max(0, reached),
      condenseAt: settings.observational?.condenseAt ?? CONDENSE_AT,
      failures,
      ...(failing === undefined ? {} : { failing }),
    });
  }

  function guarded<R extends Request>(handler: (req: R) => Response | Promise<Response>) {
    return async (req: R, server: Server) => withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  }

  return {
    "/api/threads/:id/observations": { GET: guarded(getObservations) },
  };
}
