// The PTY on the fake shell only, never the owner's own (docs/spec/terminal.md, "Tests").
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loginShell, type Pty, startPty } from "../../src/terminal/pty.ts";

// Each test starts a Bun process, which takes seconds on a loaded machine.
setDefaultTimeout(30_000);
const FAKE = [process.execPath, join(import.meta.dir, "fake-shell.ts")];
// Not under tmpdir(): Bun reads every folder above its working folder as it
// starts, and a shared macOS $TMPDIR can hold so many entries that this takes
// tens of seconds.
const fakeHome = realpathSync(mkdtempSync("/tmp/desk-pty-"));
const saved = { HOME: process.env.HOME, DESK_FOO: process.env.DESK_FOO, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };

beforeAll(() => {
  process.env.HOME = fakeHome;
  process.env.DESK_FOO = "y";
  process.env.ANTHROPIC_API_KEY = "sk-ant-not-for-the-shell";
});

afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(fakeHome, { recursive: true, force: true });
});

async function waitFor(isDone: () => boolean, what: string) {
  const deadline = Date.now() + 25_000;
  while (!isDone()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

async function startFake(killAfterMs?: number) {
  const seen = { output: "", drains: 0, exit: undefined as { code: number | null; signal: string | null } | undefined };
  const events = {
    data: (bytes: Uint8Array) => (seen.output += new TextDecoder().decode(bytes)),
    drain: () => seen.drains++,
    exit: (code: number | null, signal: string | null) => (seen.exit = { code, signal }),
  };
  const pty: Pty = startPty(FAKE, fakeHome, 80, 24, events, killAfterMs);
  await waitFor(() => seen.output.includes("READY"), "the fake to start");
  // Each reply is one line starting with a word; this returns the last one's
  // rest. The PTY may turn the fake's \r\n into \r\r\n.
  const reply = async (word: string) => {
    const pattern = new RegExp(`${word} ([^\\r\\n]*)\\r*\\n`, "g");
    await waitFor(() => seen.output.match(pattern) !== null, word);
    return [...seen.output.matchAll(pattern)].at(-1)![1]!;
  };
  return { pty, seen, reply };
}

test("the shell starts in its folder and leads its own session, with the PTY as its controlling terminal", async () => {
  const { pty, reply } = await startFake();
  pty.write("where\r");
  const where = JSON.parse(await reply("WHERE"));
  expect(where.cwd).toBe(fakeHome);
  expect(where.isTTY).toBe(true);
  expect(where.hasControllingTty).toBe(true);
  // s: a session leader; +: in the terminal's foreground group.
  expect(where.stat).toContain("s");
  expect(where.stat).toContain("+");
  expect(where.pgid).toBe(where.pid);
  expect(where.tpgid).toBe(where.pid);
  expect(where.tty).not.toMatch(/^\?+$/);
  pty.close();
});

test("the shell gets the allow-list, never a DESK_* setting or a model key from desk's environment", async () => {
  const { pty, reply } = await startFake();
  pty.write("env\r");
  const env = JSON.parse(await reply("ENV"));
  expect(env.HOME).toBe(fakeHome);
  expect(env.TERM).toBe("xterm-256color");
  expect(env.TERM_PROGRAM).toBe("desk");
  expect(env.DESK_FOO).toBeUndefined();
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  pty.close();
});

// desk counts input written since the last drain and refuses past 8 MB
// (decision 4), so drain must follow every write, buffered or not.
test("drain fires after every write, including each one larger than the PTY can take at once", async () => {
  const { pty, seen, reply } = await startFake();
  const quarterMB = new Uint8Array(256 << 10).fill(98);
  for (const round of [1, 2]) {
    pty.write(quarterMB);
    await waitFor(() => seen.drains === round, `drain ${round}`);
    await waitFor(() => seen.output.includes(`total ${round * quarterMB.length}\r`), `the fake to read round ${round}`);
  }
  // The leading \r ends the line of b's the fake has been reading.
  pty.write("\rsize\r");
  expect(await reply("SIZE")).toBe("80x24");
  await waitFor(() => seen.drains === 3, "drain after a small write");
  pty.close();
});

test("a resize reaches the program as SIGWINCH with the new size", async () => {
  const { pty, seen } = await startFake();
  pty.resize(120, 40);
  await waitFor(() => seen.output.includes("SIZE 120x40\r"), "the new size");
  pty.close();
});

test("the exit code is the program's own", async () => {
  const { pty, seen } = await startFake();
  pty.write("exit 3\r");
  await waitFor(() => seen.exit !== undefined, "the exit");
  expect(seen.exit).toEqual({ code: 3, signal: null });
});

test("closing the PTY hangs up the shell", async () => {
  const { pty, seen } = await startFake();
  pty.close();
  await waitFor(() => seen.exit !== undefined, "the hangup");
  expect(seen.exit).toEqual({ code: null, signal: "SIGHUP" });
});

test("a shell that ignores the hangup is killed once the grace is over", async () => {
  const { pty, seen, reply } = await startFake(200);
  pty.write("nohup\r");
  await reply("NOHUP");
  pty.close();
  await waitFor(() => seen.exit !== undefined, "the kill");
  expect(seen.exit).toEqual({ code: null, signal: "SIGKILL" });
});

// Only `configured` is given, so no test reads SHELL; none of these starts a shell.
test("the shell must be an absolute path to an executable file listed in /etc/shells", () => {
  const program = join(fakeHome, "fish");
  writeFileSync(program, "#!/bin/sh\n");
  chmodSync(program, 0o755);
  const notExecutable = join(fakeHome, "notes");
  writeFileSync(notExecutable, "");
  const folder = join(fakeHome, "bin");
  mkdirSync(folder);
  const listed = `# shells\n${program}\n${notExecutable}\n${folder}\nfish\n`;
  expect(loginShell(program, listed)).toEqual([program, "-l"]);
  for (const refused of [notExecutable, folder, "fish", join(fakeHome, "unlisted")]) {
    expect(() => loginShell(refused, listed)).toThrow("must be an absolute path to a program listed in /etc/shells");
  }
  expect(() => loginShell(program, "/bin/zsh\n")).toThrow(`${program} can't be the terminal's shell`);
});
