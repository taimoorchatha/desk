import { afterAll, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askerName, checkPeer, clientEnds, HIDDEN_ASKER, type Holder, judge, linuxHolders, linuxParent, selfTestPeerCheck } from "../../src/http/client-process.ts";

const onMac = process.platform === "darwin";
const onLinux = process.platform === "linux";
// The checks against real sockets run where a lookup exists. The Linux half
// has only ever run in CI: there is no Linux box beside this Mac.
const canLookUp = onMac || onLinux;
const CHROME = "/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/159.0/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper";
const WEBKIT = "/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.Networking.xpc/Contents/MacOS/com.apple.WebKit.Networking";

// desk is pid 100 and runs as uid 501. It started 200, which started 201.
// 300 is a browser started by the system, and 301 is its fork.
const desk = { pid: 100, uid: 501 };
const parents = new Map([[100, 50], [50, 1], [200, 100], [201, 200], [300, 1], [301, 300]]);
const parentOf = (pid: number) => parents.get(pid);
const holder = (pid: number, program = CHROME, uid = 501): Holder => ({ pid, uid, program });

// This test process plays desk: the server answers each request with what the
// peer check says about it.
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (req, self) => Response.json(await checkPeer(req, self)) });
afterAll(() => server.stop(true));
const url = `http://127.0.0.1:${server.port}/`;

test.skipIf(!canLookUp)("a curl that desk started is refused as desk's child", async () => {
  const curl = Bun.spawn(["/usr/bin/curl", "-s", url], { stdout: "pipe" });
  expect(await new Response(curl.stdout).json()).toEqual({ ok: false, reason: "desk-child" });
});

test.skipIf(!canLookUp)("a request from desk's own process is refused as desk's child", async () => {
  const answer = await fetch(url);
  expect(await answer.json()).toEqual({ ok: false, reason: "desk-child" });
});

test.skipIf(!onMac)("lsof is run by its absolute path, never from PATH", async () => {
  const spawn = spyOn(Bun, "spawn");
  try {
    await fetch(url);
    const programs = spawn.mock.calls.map(([argv]) => (argv as string[])[0]);
    expect(programs).toEqual(["/usr/sbin/lsof"]);
  } finally {
    spawn.mockRestore();
  }
});

test.skipIf(!canLookUp)("the start-up self-test passes where the check can see desk's own connection", async () => {
  expect(await selfTestPeerCheck(server.port!)).toEqual({ ok: true });
});

test("the self-test fails, and says why, when the lookup sees nothing or the wrong process", async () => {
  const blind = await selfTestPeerCheck(server.port!, async () => []);
  expect(blind).toEqual({ ok: false, why: expect.stringContaining("found no program") });
  const wrong = await selfTestPeerCheck(server.port!, async () => [holder(1)]);
  expect(wrong).toEqual({ ok: false, why: expect.stringContaining("found pid 1.") });
});

test("the self-test fails, and says why, when desk can't connect to its own port", async () => {
  // A port nobody listens on, as another tool's sandbox makes desk's own port look.
  const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = closed.port!;
  await closed.stop(true);
  const refused = await selfTestPeerCheck(port);
  expect(refused).toEqual({ ok: false, why: expect.stringContaining(`couldn't connect to its own port (${port})`) });
});

test("only the client's end of the connection counts, not desk's own end", () => {
  // Real output: pid 2239 is the server, and holds its end of both connections.
  const output = "p2239\nu501\nf9\nn127.0.0.1:55721->127.0.0.1:55723\nf10\nn127.0.0.1:55721->127.0.0.1:40000\np2249\nu501\nf5\nn127.0.0.1:55723->127.0.0.1:55721\n";
  expect(clientEnds(output, 55723, 55721)).toEqual([{ pid: 2249, uid: 501 }]);
  expect(clientEnds(output, 55724, 55721)).toEqual([]);
  expect(clientEnds("", 55723, 55721)).toEqual([]);
});

test("the owner's browser passes, and is named after its app", () => {
  expect(judge([holder(300)], parentOf, desk)).toEqual({ ok: true, asker: "Google Chrome" });
  // A fork of the same program holds the same socket.
  expect(judge([holder(300), holder(301)], parentOf, desk)).toEqual({ ok: true, asker: "Google Chrome" });
});

test("another user's program is refused", () => {
  expect(judge([holder(300, CHROME, 502)], parentOf, desk)).toEqual({ ok: false, reason: "other-user" });
  expect(judge([holder(300), holder(301, CHROME, 0)], parentOf, desk)).toEqual({ ok: false, reason: "other-user" });
});

test("desk itself and anything it started are refused, however deep", () => {
  expect(judge([holder(100)], parentOf, desk)).toEqual({ ok: false, reason: "desk-child" });
  expect(judge([holder(201, "/usr/bin/curl")], parentOf, desk)).toEqual({ ok: false, reason: "desk-child" });
  // One holder under desk is enough, whoever else holds the socket.
  expect(judge([holder(300), holder(201)], parentOf, desk)).toEqual({ ok: false, reason: "desk-child" });
});

test("a desk that is pid 1, as in a container, still refuses itself and what it started", () => {
  const init = { pid: 1, uid: 501 };
  const under = new Map([[51, 50], [50, 1], [1, 0]]);
  const parentUnder = (pid: number) => under.get(pid);
  expect(judge([holder(51, "/usr/bin/curl")], parentUnder, init)).toEqual({ ok: false, reason: "desk-child" });
  expect(judge([holder(1, "/usr/local/bin/desk")], parentUnder, init)).toEqual({ ok: false, reason: "desk-child" });
});

test("a connection desk can't pin on one known program is refused as not found", () => {
  expect(judge([], parentOf, desk)).toEqual({ ok: false, reason: "not-found" });
  expect(judge([holder(300), holder(301, "/usr/bin/curl")], parentOf, desk)).toEqual({ ok: false, reason: "not-found" });
  expect(judge([{ pid: 300, uid: 501, program: undefined }], parentOf, desk)).toEqual({ ok: false, reason: "not-found" });
  // 999 isn't in the process table, so its ancestors can't be followed.
  expect(judge([holder(999)], parentOf, desk)).toEqual({ ok: false, reason: "not-found" });
});

test("the asker's name comes from the program's path", () => {
  expect(askerName(CHROME)).toBe("Google Chrome");
  expect(askerName(WEBKIT)).toBe("Safari (WebKit)");
  expect(askerName("/Applications/Firefox.app/Contents/MacOS/firefox")).toBe("Firefox");
  expect(askerName("/usr/bin/curl")).toBe("curl");
  expect(askerName("/tmp/<b>Sign_in*\n& more.app/Contents/MacOS/x")).toBe("bSignin more");
  expect(askerName(`/opt/${"long-name".repeat(10)}`)).toHaveLength(40);
});

// The spy sees every Bun.spawn in the process, so a child some earlier test
// file left starting another (CI's Linux run caught one mid-request) would
// fail this test. The check runs here with only microtask waits, after the one
// await that connects, so nothing but the check can start a process inside the spy.
test.skipIf(!onLinux)("on Linux the check reads /proc and starts no process", async () => {
  const socket = await Bun.connect({ hostname: "127.0.0.1", port: server.port!, socket: { data() {} } });
  const asking = { requestIP: () => ({ address: "127.0.0.1", family: "IPv4", port: socket.localPort }), port: server.port } as unknown as Parameters<typeof checkPeer>[1];
  const spawn = spyOn(Bun, "spawn");
  try {
    expect(await checkPeer(new Request(url), asking)).toEqual({ ok: false, reason: "desk-child" });
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    spawn.mockRestore();
    socket.end();
  }
});

// A copy of the parts of /proc the Linux lookup reads, so its parsing is
// tested on any machine. desk is pid 100 and listens on 4242 (0x1092).
const proc = realpathSync(mkdtempSync(join(tmpdir(), "desk-proc-")));
afterAll(() => {
  chmodSync(join(proc, "701", "fd"), 0o700);
  rmSync(proc, { recursive: true, force: true });
});
const me = process.getuid!();
const V4 = "0100007F";
const MAPPED = "0000000000000000FFFF00000100007F";
const row = (local: string, remote: string, uid: number, inode: number, state = "01") =>
  `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000 ${String(uid).padStart(5)}        0 ${inode} 1 0000000000000000 20 4 30 10 -1`;

function addProcess(pid: number, parent: number, exe: string, sockets: number[]) {
  mkdirSync(join(proc, String(pid), "fd"), { recursive: true });
  writeFileSync(join(proc, String(pid), "status"), `Name:\tx\nPid:\t${pid}\nPPid:\t${parent}\nUid:\t${me}\n`);
  symlinkSync(exe, join(proc, String(pid), "exe"));
  symlinkSync("/dev/null", join(proc, String(pid), "fd", "0"));
  sockets.forEach((inode, i) => symlinkSync(`socket:[${inode}]`, join(proc, String(pid), "fd", String(i + 3))));
}

mkdirSync(join(proc, "net"));
const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
writeFileSync(
  join(proc, "net/tcp"),
  [
    header,
    row(`${V4}:1092`, `${V4}:C350`, me, 900), // desk's own end of the browser's connection
    row(`${V4}:C350`, `${V4}:1092`, me, 901), // the browser, from port 50000
    row(`${V4}:C351`, `${V4}:1092`, me, 902), // a curl that desk's command started, from 50001
    row(`${V4}:C352`, `${V4}:1092`, me + 1, 903), // another user, from 50002
    row(`${V4}:C353`, `${V4}:1F90`, me, 904), // from 50003 to some other server
    row(`${V4}:C354`, `${V4}:1092`, me, 905, "06"), // from 50004, not established
    row(`${V4}:C356`, `${V4}:1092`, me, 907), // from 50006, held by two programs
    row(`${V4}:C357`, `${V4}:1092`, me, 908), // 50007: sshd's per-login process, no readable exe
    row(`${V4}:C358`, `${V4}:1092`, me, 909), // 50008: the same, fd folder unreadable too
    "",
  ].join("\n"),
);
writeFileSync(join(proc, "net/tcp6"), [header, row(`${MAPPED}:C355`, `${MAPPED}:1092`, me, 906), ""].join("\n"));
addProcess(100, 1, "/usr/local/bin/desk", [900]);
addProcess(150, 100, "/usr/bin/bwrap", []);
addProcess(151, 150, "/usr/bin/curl", [902]);
addProcess(300, 1, "/opt/google/chrome/chrome (deleted)", [901, 907]);
addProcess(301, 300, "/opt/google/chrome/chrome (deleted)", [901]);
addProcess(400, 1, "/usr/lib/firefox/firefox", [906]);
addProcess(500, 1, "/usr/bin/ssh", [904, 905, 907]);
// A process that isn't dumpable (sshd's per-login process) shows neither exe
// nor, on a real box, its fd folder. Both fixtures keep a readable comm.
for (const [pid, inode] of [[700, 908], [701, 909]] as const) {
  addProcess(pid, 1, "/usr/sbin/sshd", [inode]);
  unlinkSync(join(proc, String(pid), "exe"));
  writeFileSync(join(proc, String(pid), "comm"), "sshd\n");
}
chmodSync(join(proc, "701", "fd"), 0o000);
// What an exited process, or another user's, looks like: nothing to read.
mkdirSync(join(proc, "600"));
mkdirSync(join(proc, "self"));

const linuxDesk = { pid: 100, uid: me };
const judged = (clientPort: number) => judge(linuxHolders(clientPort, 4242, proc), (pid) => linuxParent(pid, proc), linuxDesk);

// The holders come in /proc's listing order, which ext4 doesn't sort.
const byPid = <T extends { pid: number }>(holders: T[]) => holders.toSorted((a, b) => a.pid - b.pid);

test("Linux: the holders of the client's socket come from the TCP table and the fd folders", () => {
  // desk (pid 100) holds its own end of this connection, inode 900, and isn't taken for the client.
  expect(byPid(linuxHolders(50000, 4242, proc))).toEqual([
    { pid: 300, uid: me, program: "/opt/google/chrome/chrome" },
    { pid: 301, uid: me, program: "/opt/google/chrome/chrome" },
  ]);
  expect(judged(50000)).toEqual({ ok: true, asker: "chrome" });
});

test("Linux: a client on a dual-stack socket is found in tcp6", () => {
  expect(judged(50005)).toEqual({ ok: true, asker: "firefox" });
});

test("Linux: a process under desk is refused by its PPid chain, through bwrap", () => {
  expect(linuxParent(151, proc)).toBe(150);
  expect(judged(50001)).toEqual({ ok: false, reason: "desk-child" });
});

test("Linux: another user's socket is refused by the uid in its row", () => {
  expect(judged(50002)).toEqual({ ok: false, reason: "other-user" });
});

test("Linux: only an established connection to desk's port counts", () => {
  expect(judged(50003)).toEqual({ ok: false, reason: "not-found" });
  expect(judged(50004)).toEqual({ ok: false, reason: "not-found" });
  expect(judged(50009)).toEqual({ ok: false, reason: "not-found" });
  expect(linuxHolders(50000, 4242, join(proc, "missing"))).toEqual([]);
});

test("Linux: a socket held by two programs is refused as not found", () => {
  expect(byPid(linuxHolders(50006, 4242, proc)).map((holder) => holder.pid)).toEqual([300, 500]);
  expect(judged(50006)).toEqual({ ok: false, reason: "not-found" });
});

// G188 over `ssh -L`: sshd's per-login process can't be inspected, so the
// check refuses it. Naming it from comm would be unverified, and on a real
// box its fd folder is unreadable too, so it is never even found.
test("Linux: a holder with no readable exe has no program and is not named from the kernel", () => {
  expect(linuxHolders(50007, 4242, proc)).toEqual([{ pid: 700, uid: me, program: undefined }]);
  expect(judged(50007)).toEqual({ ok: false, reason: "not-found" });
});

// A process whose fd folder can't be read, added for one test and removed after.
function withHidden(pid: number, parent: number, uid: number, run: () => void) {
  addProcess(pid, parent, "/usr/sbin/sshd", []);
  writeFileSync(join(proc, String(pid), "status"), `Name:\tsshd\nPid:\t${pid}\nPPid:\t${parent}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
  chmodSync(join(proc, String(pid), "fd"), 0o000);
  try {
    run();
  } finally {
    chmodSync(join(proc, String(pid), "fd"), 0o700);
    rmSync(join(proc, String(pid)), { recursive: true, force: true });
  }
}

// G188 fixed: with no visible holder, the owner's hidden processes are the
// candidates, and the owner's own sshd session passes.
test.skipIf(me === 0)("Linux: an owner's socket held only by a hidden process outside desk passes", () => {
  expect(linuxHolders(50008, 4242, proc)).toEqual([{ pid: 701, uid: me, program: undefined, hidden: true }]);
  expect(judged(50008)).toEqual({ ok: true, asker: HIDDEN_ASKER });
});

test.skipIf(me === 0)("Linux: another user's hidden process isn't a candidate", () => {
  withHidden(704, 1, me + 1, () => {
    expect(linuxHolders(50008, 4242, proc).map((holder) => holder.pid)).toEqual([701]);
  });
});

test.skipIf(me === 0)("Linux: a hidden process under desk could be the holder, so the socket is refused", () => {
  withHidden(702, 150, me, () => {
    expect(judged(50008)).toEqual({ ok: false, reason: "desk-child" });
  });
});

test.skipIf(me === 0)("Linux: a hidden process desk can't follow to pid 1 is refused as not found", () => {
  withHidden(703, 600, me, () => {
    expect(judged(50008)).toEqual({ ok: false, reason: "not-found" });
  });
});

test.skipIf(me === 0)("Linux: a visible holder is judged alone, whatever is hidden", () => {
  withHidden(702, 150, me, () => {
    expect(judged(50000)).toEqual({ ok: true, asker: "chrome" });
  });
});
