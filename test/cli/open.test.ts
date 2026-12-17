// `desk open` and the one browser opener. No test opens a real browser: the
// opener is a stand-in osascript, or desk is told DESK_NO_OPEN=1.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../../src/cli/args.ts";
import { openInBrowser, runOpen } from "../../src/cli/open.ts";
import { linkSocketPath, serveLinkSocket } from "../../src/http/link.ts";
import { freePort, runDesk, signIn, startDesk, tempHome } from "./run.ts";

// Short, because a unix socket path must fit in about 100 bytes.
const folder = realpathSync(mkdtempSync(join(tmpdir(), "dk-")));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const code = "ab".repeat(32);
const LINK = `http://127.0.0.1:4999/setup?code=${code}`;
const PRINTED = (link: string) => `Open this in your browser. It works once, within 10 minutes:\n  ${link}`;

// A stand-in for osascript: it records its stdin, arguments and environment, then exits with `exitCode`.
let made = 0;
function fakeOsascript(exitCode: number): string {
  const path = join(folder, `osascript-${++made}`);
  writeFileSync(path, `#!/bin/sh\ncat > "$0.stdin"\necho "$@" > "$0.args"\nenv > "$0.env"\nexit ${exitCode}\n`);
  chmodSync(path, 0o755);
  return path;
}

// A desk whose link socket answers `answer`, and whose /setup answers 503
// while it starts, then 403 to a request with no code.
function fakeDesk(name: string, startingFor = 0, answer?: string) {
  let asked = 0;
  const desk = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: ++asked <= startingFor ? 503 : 403 }) });
  const link = `http://127.0.0.1:${desk.port}/setup?code=${code}`;
  const home = join(folder, name);
  mkdirSync(home);
  const socket = serveLinkSocket(linkSocketPath(home), () => answer ?? link);
  const stop = () => [socket, desk].forEach((server) => server.stop(true));
  return { home, link, stop, asked: () => asked };
}

test("osascript gets the link on stdin, never as an argument, and none of desk's environment", async () => {
  process.env.DESK_TEST_SECRET_KEY = "sk-test";
  try {
    const osascript = fakeOsascript(0);
    expect(await openInBrowser(LINK, "darwin", osascript)).toBe(true);
    expect(readFileSync(`${osascript}.stdin`, "utf8")).toBe(`open location "${LINK}"\n`);
    expect(readFileSync(`${osascript}.args`, "utf8")).toBe("-\n");
    expect(readFileSync(`${osascript}.env`, "utf8")).not.toContain("sk-test");
  } finally {
    delete process.env.DESK_TEST_SECRET_KEY;
  }
});

test("only a sign-in link is opened, never on Linux, and a failed opener says so", async () => {
  const osascript = fakeOsascript(0);
  for (const url of ["https://evil.example/", `${LINK}"`, `${LINK}" & (do shell script "id") & "`]) {
    expect(await openInBrowser(url, "darwin", osascript)).toBe(false);
  }
  expect(await openInBrowser(LINK, "linux", osascript)).toBe(false);
  expect(existsSync(`${osascript}.stdin`)).toBe(false);
  expect(await openInBrowser(LINK, "darwin", fakeOsascript(1))).toBe(false);
  expect(await openInBrowser(LINK, "darwin", join(folder, "no-osascript"))).toBe(false);
});

test("desk open waits until desk is ready, then opens one fresh link", async () => {
  const desk = fakeDesk("ready", 2);
  const opened: string[] = [];
  const printed: string[] = [];
  const open = async (url: string) => {
    opened.push(`${url} after ${desk.asked()} asks`);
    return true;
  };
  await runOpen(desk.home, true, (line) => printed.push(line), open).finally(desk.stop);
  expect(opened).toEqual([`${desk.link} after 3 asks`]);
  expect(printed).toEqual(["desk: opened desk in your browser, signed in"]);
});

test("where the browser can't be opened, desk open prints the link, and it opens nothing else", async () => {
  const desk = fakeDesk("print");
  const printed: string[] = [];
  const print = (line: string) => printed.push(line);
  await runOpen(desk.home, false, print, async () => expect.unreachable());
  await runOpen(desk.home, true, print, async () => false).finally(desk.stop);
  expect(printed).toEqual([PRINTED(desk.link), PRINTED(desk.link)]);

  const other = fakeDesk("not-a-link", 0, "file:///etc/passwd");
  const opening = runOpen(other.home, true, print, async () => expect.unreachable()).finally(other.stop);
  await expect(opening).rejects.toThrow("the running desk gave no sign-in link");
});

test("desk open says how to start a desk, and with DESK_NO_OPEN=1 prints a fresh link that signs in", async () => {
  expect(parseArgs(["open"])).toEqual({ action: "open" });
  const { base, env } = tempHome();
  const none = runDesk(["open"], env);
  expect([none.code, none.stderr]).toEqual([1, `desk: no desk is running with its data in ${env.DESK_HOME}. Start it with \`desk\`.\n`]);
  const port = freePort();
  const { proc } = await startDesk(["--port", String(port)], env);
  try {
    const opened = runDesk(["open"], env);
    const link = opened.stdout.match(/http:\S+/)![0];
    expect([opened.code, opened.stdout]).toEqual([0, `${PRINTED(link)}\n`]);
    expect((await signIn(link)).cookie).toStartWith(`desk_session_${port}=`);
  } finally {
    proc.kill();
    await proc.exited;
    rmSync(base, { recursive: true, force: true });
  }
}, 20_000);
