// The sign-in peer check (docs/spec/signin.md, "The peer check"). Before desk
// opens its approval window or redeems a link, it finds the program at the
// other end of the connection, and refuses unless that program runs as the
// owner and wasn't started by desk. The answer comes from the kernel, never
// from the request. It runs only when a session is made, never on ordinary
// requests.
import { dlopen, FFIType } from "bun:ffi";
import type { Server } from "bun";
import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { processTable } from "../sandbox/processes.ts";
import { smallEnv } from "../sandbox/small-env.ts";

export type Peer = { ok: true; asker: string } | { ok: false; reason: "other-user" | "desk-child" | "not-found" };

// One process holding the client's end of the connection. `program` is the
// path of its executable, or undefined when desk can't inspect it.
// `hidden`: one of the owner's processes whose fd folder the kernel hides, so
// desk can't see whether it holds the socket (see linuxHolders).
export type Holder = { pid: number; uid: number; program: string | undefined; hidden?: true };

const onMac = process.platform === "darwin";
// By absolute path, so nothing put on desk's PATH can answer for the kernel.
const LSOF = "/usr/sbin/lsof";
const PATH_ROOM = 4096; // PROC_PIDPATHINFO_MAXSIZE in sys/proc_info.h
const libproc = onMac
  ? dlopen("/usr/lib/libSystem.B.dylib", { proc_pidpath: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } })
  : undefined;

function macProgram(pid: number): string | undefined {
  const path = new Uint8Array(PATH_ROOM);
  const length = libproc!.symbols.proc_pidpath(pid, path, PATH_ROOM);
  if (length <= 0) return undefined;
  return new TextDecoder().decode(path.subarray(0, length));
}

// lsof -F prints a `p<pid>` and a `u<uid>` line for each process, then an
// `n<name>` line for each of its sockets. desk's own end of the connection
// matches the port too, so only the name that runs from the client's port to
// desk's counts.
export function clientEnds(lsofOutput: string, clientPort: number, deskPort: number): { pid: number; uid: number }[] {
  const clientEnd = `n127.0.0.1:${clientPort}->127.0.0.1:${deskPort}`;
  const ends: { pid: number; uid: number }[] = [];
  let pid = -1;
  let uid = -1;
  for (const line of lsofOutput.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (line.startsWith("u")) uid = Number(line.slice(1));
    if (line === clientEnd) ends.push({ pid, uid });
  }
  return ends;
}

export async function macHolders(clientPort: number, deskPort: number, lsofPath = LSOF): Promise<Holder[]> {
  const lsof = Bun.spawn([lsofPath, "-nP", `-iTCP@127.0.0.1:${clientPort}`, "-sTCP:ESTABLISHED", "-Fpun"], { stdout: "pipe", stderr: "ignore", env: smallEnv() });
  const output = await new Response(lsof.stdout).text();
  return clientEnds(output, clientPort, deskPort).map((end) => ({ ...end, program: macProgram(end.pid) }));
}

// 127.0.0.1 as /proc/net/tcp prints it, and as tcp6 prints the
// ::ffff:127.0.0.1 of a client on a dual-stack socket.
const LOOPBACK = ["0100007F", "0000000000000000FFFF00000100007F"];
const ESTABLISHED = "01";

// Entries in /proc vanish as processes exit, and other users' can't be read.
function tryRead<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

// The client's socket in the kernel's TCP table: the uid that made it, and
// its inode. Columns: 1 local address, 2 remote address, 3 state, 7 uid, 9 inode.
function linuxSocket(proc: string, clientPort: number, deskPort: number): { uid: number; inode: string } | undefined {
  const hex = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");
  const local = LOOPBACK.map((address) => `${address}:${hex(clientPort)}`);
  const remote = LOOPBACK.map((address) => `${address}:${hex(deskPort)}`);
  for (const table of ["net/tcp", "net/tcp6"]) {
    const text = tryRead(() => readFileSync(join(proc, table), "utf8")) ?? "";
    const rows = text.split("\n").map((row) => row.trim().split(/\s+/));
    const row = rows.find((fields) => {
      const isClientToDesk = local.includes(fields[1]!) && remote.includes(fields[2]!);
      return isClientToDesk && fields[3] === ESTABLISHED;
    });
    if (row !== undefined) return { uid: Number(row[7]), inode: row[9]! };
  }
  return undefined;
}

// Linux has no lsof to rely on, and needs none: the holders are the processes
// whose fd folder links to the socket's inode, which is how `ss -p` finds them.
export function linuxHolders(clientPort: number, deskPort: number, proc = "/proc"): Holder[] {
  const socket = linuxSocket(proc, clientPort, deskPort);
  if (socket === undefined) return [];
  // Another user's fd folders can't be read, so the scan would find nobody.
  // The row's uid is enough to refuse, and to say why.
  if (socket.uid !== process.getuid!()) return [{ pid: -1, uid: socket.uid, program: undefined }];
  const holders: Holder[] = [];
  const hidden: Holder[] = [];
  const pids = readdirSync(proc).filter((name) => /^\d+$/.test(name));
  for (const pid of pids) {
    let fds: string[];
    try {
      fds = readdirSync(join(proc, pid, "fd"));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const isHiddenFromOwner = (code === "EACCES" || code === "EPERM") && statusUid(proc, pid) === socket.uid;
      if (isHiddenFromOwner) hidden.push({ pid: Number(pid), uid: socket.uid, program: undefined, hidden: true });
      continue;
    }
    const holdsSocket = fds.some((fd) => tryRead(() => readlinkSync(join(proc, pid, "fd", fd))) === `socket:[${socket.inode}]`);
    if (!holdsSocket) continue;
    const uid = tryRead(() => statSync(join(proc, pid)).uid) ?? -1;
    // The kernel adds " (deleted)" once the file is replaced, as an update does to a running browser.
    const program = tryRead(() => readlinkSync(join(proc, pid, "exe")))?.replace(/ \(deleted\)$/, "");
    holders.push({ pid: Number(pid), uid, program });
  }
  // G188: over `ssh -L` the holder is sshd's per-login process. It isn't
  // dumpable, so the kernel hides its fd folder even from the owner, and no
  // visible process holds the socket. The kernel's row says the socket is the
  // owner's, so the holder is one of the owner's hidden processes: they are
  // the candidates, and judge refuses unless none of them can be under desk.
  return holders.length > 0 ? holders : hidden;
}

// The real uid on a process's Uid line; status stays readable when fd isn't.
function statusUid(proc: string, pid: string): number | undefined {
  const status = tryRead(() => readFileSync(join(proc, pid, "status"), "utf8"));
  const uid = status?.match(/^Uid:\s+(\d+)/m)?.[1];
  return uid === undefined ? undefined : Number(uid);
}

export function linuxParent(pid: number, proc = "/proc"): number | undefined {
  const status = tryRead(() => readFileSync(join(proc, String(pid), "status"), "utf8"));
  const parent = status?.match(/^PPid:\s+(\d+)$/m)?.[1];
  return parent === undefined ? undefined : Number(parent);
}

// No holders means "not found", so a machine where the lookup can't run (no
// lsof, no /proc, a sandbox around desk that hides sockets) refuses, and the
// self-test below reports it.
async function findHolders(clientPort: number, deskPort: number): Promise<Holder[]> {
  try {
    return onMac ? await macHolders(clientPort, deskPort) : linuxHolders(clientPort, deskPort);
  } catch {
    return [];
  }
}

function parentLookup(): (pid: number) => number | undefined {
  if (!onMac) return linuxParent;
  const parents = new Map(processTable().map(([pid, parent]) => [pid!, parent!]));
  return (pid) => parents.get(pid);
}

// A process and its ancestors, up to pid 1. Undefined when a link is missing:
// a process desk can't follow isn't trusted.
function lineage(pid: number, parentOf: (pid: number) => number | undefined): number[] | undefined {
  const line: number[] = [];
  let current = pid;
  while (current > 1) {
    line.push(current);
    const parent = parentOf(current);
    // The table is read while processes come and go, so a loop is possible.
    if (parent === undefined || line.length > 256) return undefined;
    current = parent;
  }
  // Pid 1 is in the line because desk is pid 1 in a container. Its own parent
  // is never looked up, so a /proc that hides pid 1 can't refuse every browser.
  if (current === 1) line.push(1);
  return line;
}

// The name the window shows for a program: the outermost .app in its path,
// else its file name, cut to 40 plain characters.
export function askerName(program: string): string {
  // Safari's requests come from WebKit's networking service, which is in no .app.
  if (basename(program) === "com.apple.WebKit.Networking") return "Safari (WebKit)";
  const app = program.split("/").find((part) => part.endsWith(".app"));
  const name = app === undefined ? basename(program) : app.slice(0, -".app".length);
  return name.replace(/[^\p{L}\p{N} .-]/gu, "").slice(0, 40);
}

// What the window and the tries count call a holder desk can't inspect.
export const HIDDEN_ASKER = "ssh tunnel or another hidden program";

// After a fork several processes can hold one socket, so every holder must
// pass. desk's own process is refused too: nothing real signs in from inside desk.
export function judge(holders: Holder[], parentOf: (pid: number) => number | undefined, desk = { pid: process.pid, uid: process.getuid!() }): Peer {
  if (holders.length === 0) return { ok: false, reason: "not-found" };
  if (holders.some((holder) => holder.uid !== desk.uid)) return { ok: false, reason: "other-user" };
  const lines = holders.map((holder) => lineage(holder.pid, parentOf));
  if (lines.some((line) => line?.includes(desk.pid))) return { ok: false, reason: "desk-child" };
  // Hidden candidates (linuxHolders): any one may hold the socket, so each
  // must be followed to pid 1 outside desk. desk's sandboxed commands run in
  // their own pid namespace under bwrap, so they can't move out from under it.
  const isHidden = holders.every((holder) => holder.hidden);
  if (isHidden) {
    const isEachFollowed = lines.every((line) => line !== undefined);
    return isEachFollowed ? { ok: true, asker: HIDDEN_ASKER } : { ok: false, reason: "not-found" };
  }
  // A browser's connection is held by one program, and the window can name only one.
  const program = holders[0]!.program;
  const isOneKnownProgram = program !== undefined && holders.every((holder) => holder.program === program);
  const isFollowed = lines.every((line) => line !== undefined);
  if (!isOneKnownProgram || !isFollowed) return { ok: false, reason: "not-found" };
  return { ok: true, asker: askerName(program) };
}

export async function checkPeer(req: Request, server: Server<unknown>): Promise<Peer> {
  const client = server.requestIP(req);
  if (client === null || server.port === undefined) return { ok: false, reason: "not-found" };
  const holders = await findHolders(client.port, server.port);
  return judge(holders, parentLookup());
}

// At start-up desk checks one connection it opens to its own port. The only
// right answer is "desk-child", held by desk's own pid. Any other answer means
// the check can't see sockets on this machine, and every browser would be
// refused and told another user is asking. The caller then shows no window
// and lets a link work without the check, so the owner is never locked out.
export async function selfTestPeerCheck(deskPort: number, find = findHolders): Promise<{ ok: true } | { ok: false; why: string }> {
  // Another tool's sandbox around desk can refuse this connection. That is an
  // answer to report, not a reason to stop desk from starting.
  const connecting = Bun.connect({ hostname: "127.0.0.1", port: deskPort, socket: { data() {} } });
  const socket = await connecting.catch(() => undefined);
  if (socket === undefined) return { ok: false, why: `desk couldn't connect to its own port (${deskPort}), so the sign-in check can't run. desk may run inside something that blocks local connections.` };
  const holders = await find(socket.localPort, deskPort);
  socket.end();
  const peer = judge(holders, parentLookup());
  const isDeskAlone = holders.length > 0 && holders.every((holder) => holder.pid === process.pid);
  if (isDeskAlone && !peer.ok && peer.reason === "desk-child") return { ok: true };
  const found = holders.length === 0 ? "found no program" : `found pid ${holders.map((holder) => holder.pid).join(", ")}`;
  const source = onMac ? LSOF : "/proc";
  return { ok: false, why: `the sign-in check looked up desk's own connection (pid ${process.pid}) and ${found}. ${source} may be missing, or desk runs inside something that hides sockets.` };
}
