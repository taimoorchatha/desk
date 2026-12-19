// The browser's policy (docs/spec/browser.md, BR1): a command's policy plus
// the browsers folder, Chromium's two rules and the owner's localhost ports.
// Chromium isn't installed here, so cat and curl stand in for it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { browserPolicy, browsersFolder, defaultPolicy, readablePaths, sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";
import { seatbeltArgs } from "../../src/sandbox/seatbelt.ts";
import type { SandboxPolicy } from "../../src/types.ts";
import { skipWithoutSandbox } from "./required.ts";

const noSeatbelt = process.platform !== "darwin" || skipWithoutSandbox(sandboxAvailable() === "seatbelt");
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-browser-policy-")));
const home = join(base, "home");
const ws = join(base, "ws");
const savedHome = process.env.HOME;
// On Linux the browsers folder follows XDG_CACHE_HOME, which would put the
// test's fake Chromium into the owner's real cache.
const savedXdgCache = process.env.XDG_CACHE_HOME;
const CHROMIUM_RULES = ['(allow mach-register (global-name-regex #"^org\\.chromium\\."))', '(allow iokit-open (iokit-user-client-class "RootDomainUserClient"))'];
let tmp = "";

beforeAll(() => {
  mkdirSync(home);
  mkdirSync(ws);
  writeFileSync(join(home, "secret.txt"), "HOME-SECRET");
  process.env.HOME = home;
  delete process.env.XDG_CACHE_HOME;
  mkdirSync(browsersFolder(), { recursive: true });
  writeFileSync(join(browsersFolder(), "entry"), "CHROMIUM");
  tmp = threadTempDir(`t-browser-policy-${process.pid}`);
});

afterAll(() => {
  process.env.HOME = savedHome;
  if (savedXdgCache !== undefined) process.env.XDG_CACHE_HOME = savedXdgCache;
  rmSync(base, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

const profileOf = (policy: SandboxPolicy) => seatbeltArgs(["/usr/bin/true"], policy, [home])[2]!;

function run(argv: string[], policy: SandboxPolicy): Promise<{ code: number | null; output: string }> {
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: tmp };
  const child = sandboxedSpawn(argv, policy, { cwd: ws, env });
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  return new Promise((resolve) => child.once("close", (code) => resolve({ code, output })));
}

describe("the browser policy", () => {
  test("its profile holds Chromium's two rules and one rule per port; a command's holds none", () => {
    for (const network of [false, true]) {
      const command = profileOf(defaultPolicy(ws, tmp, network));
      const browser = profileOf(browserPolicy(defaultPolicy(ws, tmp, network), [5173, 8765]));
      for (const rule of CHROMIUM_RULES) {
        expect(browser).toContain(rule);
        expect(command).not.toContain(rule);
      }
      expect(browser.split("\n").slice(-2)).toEqual(['(allow network-outbound (remote ip "localhost:5173"))', '(allow network-outbound (remote ip "localhost:8765"))']);
      expect(command).not.toContain('"localhost:5173"');
    }
  });

  test("a port outside 1024 to 65535, desk's own port, or an eleventh port throws", () => {
    const command = defaultPolicy(ws, tmp, false);
    for (const port of [0, 80, 1023, 65536, 5173.5, Number.NaN, config.port]) {
      expect(() => browserPolicy(command, [port])).toThrow(`can't be given port ${port}`);
    }
    const eleven = Array.from({ length: 11 }, (_, i) => 5000 + i);
    expect(() => browserPolicy(command, eleven)).toThrow("at most 10");
    // The profile checks again, since the port is pasted into its text.
    expect(() => profileOf({ ...command, browser: { localPorts: [80] } })).toThrow("can't be given port 80");
  });

  test("the browsers folder is in a browser policy's readable list, never a command's", () => {
    expect(readablePaths()).not.toContain(browsersFolder());
    expect(defaultPolicy(ws, tmp, false).readable).not.toContain(browsersFolder());
    expect(browserPolicy(defaultPolicy(ws, tmp, false), []).readable).toContain(browsersFolder());
  });

  test("the browsers folder these tests write lies inside their own temp folder", () => {
    expect(browsersFolder().startsWith(base + "/")).toBe(true);
  });
});

describe.skipIf(noSeatbelt)("the browser policy in seatbelt", () => {
  test("only a browser policy reads the browsers folder", async () => {
    const cat = ["/bin/cat", join(browsersFolder(), "entry")];
    expect((await run(cat, defaultPolicy(ws, tmp, false))).output).toBe("");
    expect(await run(cat, browserPolicy(defaultPolicy(ws, tmp, false), []))).toEqual({ code: 0, output: "CHROMIUM" });
  });

  test("a home file stays unreadable under a browser policy", async () => {
    const result = await run(["/bin/cat", join(home, "secret.txt")], browserPolicy(defaultPolicy(ws, tmp, true), [5173]));
    expect(result.code).not.toBe(0);
    expect(result.output).not.toContain("HOME-SECRET");
  });

  test("an owner's port opens exactly that port on localhost, with the network on or off", async () => {
    const opened = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("OPENED") });
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("OTHER") });
    const curl = (port: number) => ["/usr/bin/curl", "-s", "--max-time", "5", `http://127.0.0.1:${port}/`];
    try {
      for (const network of [false, true]) {
        const policy = browserPolicy(defaultPolicy(ws, tmp, network), [opened.port!]);
        expect((await run(curl(opened.port!), policy)).output).toBe("OPENED");
        expect((await run(curl(other.port!), policy)).output).toBe("");
        expect((await run(curl(opened.port!), defaultPolicy(ws, tmp, network))).output).toBe("");
      }
    } finally {
      opened.stop(true);
      other.stop(true);
    }
  });
});
