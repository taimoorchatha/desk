// POST /api/metrics/page: the page's once-a-minute summary of how slow it felt,
// kept in metrics.db beside the server's own numbers (pool.md, "Always-on
// metrics"). Guarded like every other route. Only numbers are accepted, in
// arrays of a fixed size, and nothing is ever sent on or put in the event log.
import { z } from "zod";
import type { Metrics } from "../store/metrics.ts";
import type { Guard } from "./guard.ts";
import { badRequest, readBody, withSecurityHeaders } from "./routes.ts";

export const INPUT_DELAY_SERIES = "page.input_delay";
export const LONG_TASK_SERIES = "page.long_task";

// The page sends at most MAX_SAMPLES of each, about 10 bytes apiece.
const MAX_SAMPLES = 1000;
const MAX_BODY_BYTES = 32 * 1024;
const ONE_HOUR_MS = 3_600_000;

const milliseconds = z.number().min(0).max(ONE_HOUR_MS);
const pageBody = z.object({
  inputDelay: z.array(milliseconds).max(MAX_SAMPLES),
  longTasks: z.array(milliseconds).max(MAX_SAMPLES),
});

export function createMetricsRoutes(deps: { guard: Guard; metrics?: Metrics }) {
  const { guard, metrics } = deps;
  // Refused on the header before the body is read, so a huge one is never held in memory.
  async function postPage(req: Request): Promise<Response> {
    if (!metrics) return new Response("Metrics are off: desk has no metrics.db", { status: 503 });
    const length = Number(req.headers.get("content-length"));
    const isSizeKnown = req.headers.has("content-length") && Number.isInteger(length);
    if (!isSizeKnown || length > MAX_BODY_BYTES) return new Response("Body too large", { status: 413 });

    const body = await readBody(req, pageBody);
    if (typeof body === "string") return badRequest(body);
    metrics.recordSamples(INPUT_DELAY_SERIES, body.inputDelay);
    metrics.recordSamples(LONG_TASK_SERIES, body.longTasks);
    return Response.json({ ok: true });
  }

  const guarded = async (req: Request, server: { upgrade?: unknown }) => withSecurityHeaders(guard.check(req, server) ?? (await postPage(req)));
  return { "/api/metrics/page": { POST: guarded } };
}
