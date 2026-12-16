// The routes that list this desk's signed-in browsers and end their sessions,
// for Settings → Browsers (docs/spec/signin.md). They can sign every browser
// out, so review changes here as a guard rail.
import { z } from "zod";
import type { Guard } from "./guard.ts";
import { readBody, withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };

const revokeBody = z.union([z.object({ id: z.string().regex(/^[0-9a-f]{16}$/) }), z.object({ all: z.literal(true) })]);

export function createSessionRoutes(guard: Guard) {
  function getSessions(req: Request): Response {
    return Response.json(guard.listSessions(req));
  }

  function postSignOut(req: Request): Response {
    guard.signOut(req);
    return Response.json({ ok: true }, { headers: { "set-cookie": guard.clearedCookie() } });
  }

  async function postRevoke(req: Request): Promise<Response> {
    const body = await readBody(req, revokeBody);
    if (typeof body === "string") return new Response(body, { status: 400 });
    if ("id" in body) return Response.json({ ok: true, signedOut: guard.revoke(body.id) });
    // Everywhere includes this browser, so its cookie goes too.
    const signedOut = guard.revoke("all");
    return Response.json({ ok: true, signedOut }, { headers: { "set-cookie": guard.clearedCookie() } });
  }

  const guarded = (handler: (req: Request) => Response | Promise<Response>) => async (req: Request, server: Server) =>
    withSecurityHeaders(guard.check(req, server) ?? (await handler(req)));
  return {
    "/api/sessions": { GET: guarded(getSessions) },
    "/api/sign-out": { POST: guarded(postSignOut) },
    "/api/sessions/revoke": { POST: guarded(postRevoke) },
  };
}
