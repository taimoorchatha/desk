// "When a chat under this one finishes" (docs/spec/child-chats.md, decision
// 13): the owner's choice for a chat, appended as the children package's
// event children.when_done. Only the owner writes it: this guarded route, and
// settings.json's default stored in each new chat (defaultWhenDone), so no
// tool, peer or model can make a chat continue on its own.
import { z } from "zod";
import { WHEN_DONE, whenDoneOf } from "../children/triage.ts";
import { appendEvent, eventsOfTypes } from "../store/events.ts";
import { badRequest, type HttpDeps, readBody, withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };
type ThreadRequest = Request & { params: { id: string } };

const whenDoneBody = z.object({ whenDone: z.enum(WHEN_DONE) });

export function createChildrenRoutes(deps: HttpDeps) {
  const { db } = deps;
  const kindOf = db.query<{ kind: string | null }, [string]>("SELECT kind FROM threads WHERE id = ?");

  // As with the pickers, choosing what's already set appends nothing.
  async function postChildren(req: ThreadRequest): Promise<Response> {
    const thread = req.params.id;
    const row = kindOf.get(thread);
    if (!row) return new Response("No such thread", { status: 404 });
    const body = await readBody(req, whenDoneBody);
    if (typeof body === "string") return badRequest(body);
    // A side question has no tools and an imported record never runs, so neither starts chats.
    const isChat = row.kind === null || row.kind === "chat";
    if (!isChat) return new Response("Only a chat has chats under it.", { status: 409 });
    const now = whenDoneOf(eventsOfTypes(db, ["children.when_done"], thread));
    if (now === body.whenDone) return Response.json({ whenDone: now, changed: false });
    const event = appendEvent(db, deps.node, deps.clock, { thread, type: "children.when_done", data: { mode: body.whenDone } });
    deps.bus.publish({ type: "event", event });
    return Response.json({ whenDone: body.whenDone, changed: true });
  }

  const guarded = <R extends Request>(handler: (req: R) => Response | Promise<Response>) => async (req: R, server: Server) =>
    withSecurityHeaders(deps.guard.check(req, server) ?? (await handler(req)));
  return { "/api/threads/:id/children": { POST: guarded(postChildren) } };
}
