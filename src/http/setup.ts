// The sign-in link's landing route: a one-time setup code becomes the
// browser's session cookie. Its handler asks the guard for the signed-out
// check, so this file decides who signs in; review changes as a guard rail.
import type { Peer } from "./client-process.ts";
import type { Guard } from "./guard.ts";
import { withSecurityHeaders } from "./routes.ts";

type Server = { upgrade?: unknown };

// checkPeer says which program opened the link, read from the kernel
// (client-process.ts). The one way to go without it is to name the reason:
// desk's start-up self-test hasn't passed, so the check can't be trusted on
// this machine. A link then signs in without it, as it always did, and the
// owner is never locked out. There is no default, so a caller that forgets
// the check can't turn it off.
export type SetupDeps = { checkPeer: ((req: Request) => Promise<Peer>) | "self-test-not-passed" };

const BAD_CODE = "Setup code is invalid, expired or already used";
const REFUSALS = {
  "other-user": "This link can't sign this browser in. desk signs in only programs run by the account desk runs as.",
  "desk-child": "This program can't sign in, because desk itself started it. Open the link in your own browser.",
  "not-found": "desk couldn't tell which program opened this link, and it refuses when it can't. The link still works: open it again in your browser.",
};

export function createSetupRoutes(guard: Guard, deps: SetupDeps) {
  // TypeScript refuses a caller that leaves the check out. This stops one that
  // got past it (a cast, a value that is undefined when desk runs) as desk
  // starts, before it can become a /setup that quietly checks nothing.
  const checkPeer = deps?.checkPeer;
  const isNamed = typeof checkPeer === "function" || checkPeer === "self-test-not-passed";
  if (!isNamed) throw new Error("/setup needs a peer check, or the named reason to go without one");

  async function setup(req: Request): Promise<Response> {
    const code = new URL(req.url).searchParams.get("code") ?? "";
    // Before the peer check, which starts a process on macOS: any web page
    // can make a browser GET this route, and must not make desk run anything.
    if (!guard.codeWorks(code)) return new Response(BAD_CODE, { status: 403 });

    // Before the code is used up, so a link that leaked (through `ps`, a log
    // or the printed line) and was opened by someone else still works for the owner.
    const peer = typeof checkPeer === "function" ? await checkPeer(req) : undefined;
    // The connection the check looked at may belong to someone else by now.
    if (req.signal.aborted) return new Response("The request was closed", { status: 400 });
    if (peer && !peer.ok) return new Response(REFUSALS[peer.reason], { status: 403 });

    // Two requests can get this far with one code; only the first redeems it.
    const tokens = guard.redeem(code, { browser: peer?.asker, cookie: req.headers.get("cookie") });
    if (!tokens) return new Response(BAD_CODE, { status: 403 });
    // The page's token goes in the fragment, which the browser sends nowhere:
    // not to a server, a log or a Referer. The page moves it to its own
    // storage as it loads (src/web/session.ts).
    return new Response(null, {
      status: 302,
      headers: { location: `/#s=${tokens.page}`, "set-cookie": guard.sessionCookie(tokens.cookie) },
    });
  }

  // A link is opened by a browser with no session, so this is the guard's
  // signed-out check. guard.check would refuse: it exempts no path.
  const guarded = (handler: (req: Request) => Response | Promise<Response>) => async (req: Request, _server: Server) =>
    withSecurityHeaders(guard.checkSignedOut(req) ?? (await handler(req)));
  return { "/setup": { GET: guarded(setup) } };
}
