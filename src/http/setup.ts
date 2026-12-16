// The sign-in link's landing route: a one-time setup code becomes the
// browser's session cookie. The guard lets only this GET through without a
// session, so this file decides who signs in; review changes as a guard rail.
import type { Guard } from "./guard.ts";
import { withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };

export function createSetupRoutes(guard: Guard) {
  function setup(req: Request): Response {
    const code = new URL(req.url).searchParams.get("code") ?? "";
    const token = guard.redeem(code);
    if (!token) return new Response("Setup code is invalid, expired or already used", { status: 403 });
    return new Response(null, {
      status: 302,
      headers: { location: "/", "set-cookie": guard.sessionCookie(token) },
    });
  }

  const guarded = (handler: (req: Request) => Response | Promise<Response>) => async (req: Request, server: Server) =>
    withSecurityHeaders(guard.check(req, server) ?? (await handler(req)));
  return { "/setup": { GET: guarded(setup) } };
}
