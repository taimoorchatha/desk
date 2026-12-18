// `desk link` signs in a new browser without a restart: the running desk
// listens on a unix socket in DESK_HOME and answers each request with a fresh
// one-time setup link. The browser guard doesn't apply here, because no
// browser can reach a unix socket; the file's permissions are the guard. Only
// the owner's user can connect (the socket is 0600 inside a 0700 DESK_HOME),
// and sandboxed commands can't: DESK_HOME is hidden from them and unix
// sockets are closed to them.
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";

export function linkSocketPath(home: string): string {
  return join(home, "link.sock");
}

// `machines` answers /machines/... with the handlers the browser reaches
// behind the guard (cloud.md, Increment 2, approved by the owner). Machine
// actions are owner actions, and this socket is the owner-only channel:
// `desk remote` comes in here, as `desk link` does.
type MachinesDoor = (req: Request, path: string) => Response | Promise<Response>;

// What `desk link --revoke-all` hears back. Each desk keeps its own sessions,
// so the port says which desk signed its browsers out.
export type RevokedAll = { signedOut: number; port: number };

// peerCheckOn answers once desk's start-up test of the sign-in peer check has
// run, which is after this socket opens. `bun run dev` asks it (A1-13).
export function serveLinkSocket(
  path: string,
  freshLink: () => string,
  machines?: MachinesDoor,
  revokeAll?: () => RevokedAll,
  peerCheckOn?: () => Promise<boolean>,
) {
  // A socket file left by a desk that crashed would refuse the bind.
  rmSync(path, { force: true });
  // Created 0600 rather than chmod-ed after, so it is never open to others.
  const umask = process.umask(0o177);
  try {
    return Bun.serve({
      unix: path,
      async fetch(req) {
        const { pathname } = new URL(req.url);
        const isMachines = pathname === "/machines" || pathname.startsWith("/machines/");
        if (machines && isMachines) return machines(req, pathname.slice("/machines".length));
        // The same as "Sign out everywhere" in Settings, for an owner with no signed-in browser left.
        const isRevokeAll = req.method === "POST" && pathname === "/revoke-all";
        if (revokeAll && isRevokeAll) return Response.json(revokeAll());
        const isPeerCheckRequest = req.method === "GET" && pathname === "/peer-check";
        if (peerCheckOn && isPeerCheckRequest) return new Response((await peerCheckOn()) ? "on" : "off");
        const isLinkRequest = req.method === "POST" && pathname === "/link";
        if (!isLinkRequest) return new Response("Not found", { status: 404 });
        return new Response(freshLink());
      },
    });
  } finally {
    process.umask(umask);
  }
}

export async function requestLink(path: string): Promise<string> {
  try {
    const res = await fetch("http://desk/link", { method: "POST", unix: path });
    return await res.text();
  } catch {
    throw new Error(`no desk is running with its data in ${dirname(path)}. Start it with \`desk\`.`);
  }
}

// Whether the running desk checks which program opens a sign-in link. Only a
// plain "on" counts: a desk that can't say is treated as one that doesn't.
export async function requestPeerCheck(path: string): Promise<boolean> {
  const res = await fetch("http://desk/peer-check", { unix: path }).catch(() => null);
  if (!res) throw new Error(`no desk is running with its data in ${dirname(path)}. Start it with \`desk\`.`);
  return (await res.text()) === "on";
}

export async function requestRevokeAll(path: string): Promise<RevokedAll> {
  const res = await fetch("http://desk/revoke-all", { method: "POST", unix: path }).catch(() => null);
  if (!res) throw new Error(`no desk is running with its data in ${dirname(path)}. Start it with \`desk\`.`);
  // A desk started before this command existed answers 404.
  if (!res.ok) throw new Error("the running desk is older than this command. Restart it, then try again.");
  return (await res.json()) as RevokedAll;
}
