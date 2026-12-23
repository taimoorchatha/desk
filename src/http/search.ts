// GET /api/search?q=: the chats whose title matches, then the messages that
// hold the words, in every chat. The index (src/search) is a package of its
// own; this file only keeps it current and serves it.
import { z } from "zod";
import { createSearchIndex } from "../search/index.ts";
import { badRequest, type HttpDeps, withSecurityHeaders } from "./routes.ts";
import { newThreadDefaults } from "./settings.ts";

const HIT_LIMIT = 50;
const TITLE_LIMIT = 20;

const searchQuery = z.object({ q: z.string().max(200) });

export function createSearchRoutes(deps: HttpDeps) {
  const { guard } = deps;
  const guarded = (handler: (req: Request) => Response) => async (req: Request, server: { upgrade?: unknown }) =>
    withSecurityHeaders(guard.check(req, server) ?? handler(req));

  const index = createSearchIndex(deps.db);
  if (!index) {
    const off = () => new Response("Search is off: this SQLite was built without FTS5", { status: 503 });
    return { "/api/search": { GET: guarded(off) } };
  }

  // A failure here must never reach the reply loop that published the event.
  function keepCurrent(): void {
    try {
      index!.catchUp();
    } catch (error) {
      console.warn(`desk: search couldn't index the newest events: ${error}`);
    }
  }
  // Reading from the cursor, not indexing the event given, so an event that
  // was never published (or written before this ran) is found all the same.
  keepCurrent();
  deps.bus.subscribe((frame) => {
    if (frame.type === "event") keepCurrent();
  });

  function getSearch(req: Request): Response {
    const params = Object.fromEntries(new URL(req.url).searchParams);
    const query = searchQuery.safeParse(params);
    if (!query.success) return badRequest(z.prettifyError(query.error));
    const untitled = [deps.defaults.title, newThreadDefaults(deps).title];
    const titles = index!.titles(query.data.q, TITLE_LIMIT, untitled);
    return Response.json({ titles, messages: index!.search(query.data.q, HIT_LIMIT) });
  }

  return { "/api/search": { GET: guarded(getSearch) } };
}
