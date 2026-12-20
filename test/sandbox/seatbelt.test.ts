// macOS only: a home folder reached through a symlink stays unreadable at
// both ends. The profile names home by its given and real path, and SBPL
// joins the filters of one rule with OR, so they must be wrapped in require-all.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seatbeltArgs } from "../../src/sandbox/seatbelt.ts";
import { defaultPolicy, sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "./required.ts";

const onMac = process.platform === "darwin";
const noSeatbelt = !onMac || skipWithoutSandbox(sandboxAvailable() === "seatbelt");
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-seatbelt-")));
const realHome = join(base, "real-home");
const home = join(base, "home");
const ws = join(base, "ws");
const savedHome = process.env.HOME;
let tmp = "";

beforeAll(() => {
  mkdirSync(realHome);
  mkdirSync(ws);
  writeFileSync(join(realHome, "secret.txt"), "PLANTED-SECRET");
  symlinkSync(realHome, home);
  process.env.HOME = home;
  tmp = threadTempDir(`t-seatbelt-${process.pid}`);
});

afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

function cat(path: string): Promise<{ code: number | null; output: string }> {
  const policy = defaultPolicy(ws, tmp, false);
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: tmp };
  const child = sandboxedSpawn(["/bin/cat", path], policy, { cwd: ws, env });
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  return new Promise((resolve) => child.once("close", (code) => resolve({ code, output })));
}

describe.skipIf(noSeatbelt)("seatbelt with a symlinked HOME", () => {
  test("home is unreadable through the symlink", async () => {
    const run = await cat(join(home, "secret.txt"));
    expect(run.output).not.toContain("PLANTED-SECRET");
    expect(run.code).not.toBe(0);
  });

  test("home is unreadable through its real path", async () => {
    const run = await cat(join(realHome, "secret.txt"));
    expect(run.output).not.toContain("PLANTED-SECRET");
    expect(run.code).not.toBe(0);
  });

  test("files outside home stay readable", async () => {
    const run = await cat("/etc/hosts");
    expect(run.code).toBe(0);
  });
});

function sh(command: string): Promise<{ code: number | null; output: string }> {
  const policy = defaultPolicy(ws, tmp, false);
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: tmp };
  const child = sandboxedSpawn(["/bin/sh", "-c", command], policy, { cwd: ws, env });
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  return new Promise((resolve) => child.once("close", (code) => resolve({ code, output })));
}

// C/ and 0/ beside T/ are owner-only and list every app's caches and state (audit SBX-5).
describe.skipIf(noSeatbelt)("seatbelt and the per-user folders", () => {
  test("T/, C/, 0/ and the folder above them can't be listed", async () => {
    for (const name of ["DARWIN_USER_TEMP_DIR", "DARWIN_USER_CACHE_DIR", "DARWIN_USER_DIR"]) {
      const run = await sh(`ls "$(getconf ${name})"`);
      expect(run.output).toContain("Operation not permitted");
      expect(run.code).not.toBe(0);
    }
    expect((await sh('ls "$(getconf DARWIN_USER_TEMP_DIR)/.."')).code).not.toBe(0);
  });

  test("the thread's own temp folder inside T/ stays usable", async () => {
    const run = await sh(`echo kept > "${tmp}/f" && cat "${tmp}/f"`);
    expect(run.output).toBe("kept\n");
  });
});

// POSIX shared memory has one namespace per machine (audit SBX-4).
const python = Bun.which("python3");
describe.skipIf(noSeatbelt || python === null)("seatbelt and POSIX shared memory", () => {
  test("a command can't open the owner's shared memory by name", async () => {
    const name = `desk_sxb_${process.pid}`;
    const hold = `import sys\nfrom multiprocessing import shared_memory as s\nx = s.SharedMemory(name="${name}", create=True, size=16)\nx.buf[:6] = b"SECRET"\nprint("ready", flush=True)\nsys.stdin.read()\nx.close(); x.unlink()`;
    const holder = Bun.spawn([python!, "-I", "-c", hold], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    await holder.stdout.getReader().read();
    try {
      const read = `from multiprocessing import shared_memory as s; print(bytes(s.SharedMemory(name="${name}").buf[:6]))`;
      const run = await sh(`${python} -I -c '${read}'`);
      expect(run.output).not.toContain("SECRET");
      expect(run.output).toContain("Operation not permitted");
    } finally {
      holder.stdin.end();
      await holder.exited;
    }
  });

  test("Python's multiprocessing locks and shared memory still work", async () => {
    const script = "import multiprocessing as m; from multiprocessing import shared_memory as s; m.Lock().acquire(); x = s.SharedMemory(create=True, size=8); x.close(); x.unlink(); print(\"ok\")";
    expect((await sh(`${python} -I -c '${script}'`)).output).toBe("ok\n");
  });

  // libnotify maps this read-only page; without it libc re-reads the zone
  // file on every localtime(), and ls -l or Python logging slow 40-fold.
  test("libnotify's notification page opens read-only, and only read-only", async () => {
    const open = (flag: string) => `_posixshmem.shm_open("apple.shm.notification_center", os.${flag}, 0)`;
    const script = `import _posixshmem, os\n${open("O_RDONLY")}\nprint("read")\ntry:\n    ${open("O_RDWR")}\nexcept PermissionError:\n    print("no write")`;
    expect((await sh(`${python} -I -c '${script}'`)).output).toBe("read\nno write\n");
  });
});

// macOS 15 and 26 let a command reach a local server with the network on
// unless the localhost deny is the last network rule, after the mDNSResponder
// allow (CIX4-1); spawn.test.ts checks what a command reaches. Needs macOS only for getconf.
describe.skipIf(!onMac)("seatbelt with the network on", () => {
  const profile = () => seatbeltArgs(["/usr/bin/true"], defaultPolicy(ws, tmp, true), [home])[2]!;

  test("localhost is left out of the allow", () => {
    expect(profile()).toContain('(allow network-outbound (require-all (remote ip4 "*:*") (require-not (remote ip "localhost:*"))))');
  });

  test("localhost is denied as ip, ip4, tcp and udp, by the last network rule, after the mDNSResponder allow", () => {
    const network = profile().split("\n").filter((rule) => rule.includes("network"));
    expect(network.at(-1)).toBe('(deny network-outbound (remote ip "localhost:*") (remote ip4 "localhost:*") (remote tcp "localhost:*") (remote udp "localhost:*"))');
    expect(network.at(-2)).toBe('(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))');
  });
});
