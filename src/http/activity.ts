// GET /api/activity: the numbers Activity can't take from the page's own copy
// of the log (src/pool/activity.ts). Guarded like every route. It is read
// when the page asks, a few seconds apart while Activity is open, and never
// on the reply path.
import type { Database } from "bun:sqlite";
import type { Metrics } from "../store/metrics.ts";
import { buildActivity } from "../pool/activity.ts";
import { runningPool } from "../pool/index.ts";
import { probe } from "../pool/probe/index.ts";
import { commandWatch } from "../pool/watch.ts";
import type { Guard } from "./guard.ts";
import { withSecurityHeaders } from "./routes.ts";

export function createActivityRoutes(deps: { guard: Guard; db: Database; metrics?: Metrics; now?: () => number }) {
  const { guard, db, metrics } = deps;
  function activity(): Response {
    const pool = runningPool();
    const now = (deps.now ?? Date.now)();
    return Response.json(buildActivity({ db, sample: pool?.latest(), history: pool?.history(), metrics, cores: probe.cores(), watch: commandWatch, now }));
  }
  const getActivity = (req: Request, server: { upgrade?: unknown }) => withSecurityHeaders(guard.check(req, server) ?? activity());
  return { "/api/activity": { GET: getActivity } };
}
