import { afterAll, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canShowWindow, inScreenSession, linuxCanShow, linuxWindow, macWindow, windowText } from "../../src/http/signin-dialog.ts";

const onMac = process.platform === "darwin";
const folder = realpathSync(mkdtempSync(join(tmpdir(), "desk-window-")));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

// A stand-in for a window program: it records what it was given, then does
// `body`. Every stand-in is a link to one script, because macOS takes about
// half a second to check each new executable the first time it runs. No test
// here opens a real window.
const script = join(folder, "program");
writeFileSync(script, `#!/bin/sh\ncat > "$0.stdin"\nfor arg in "$@"; do printf '%s\\0' "$arg"; done > "$0.args"\n. "$0.body"\n`);
chmodSync(script, 0o755);
let made = 0;
function fakeProgram(body: string): string {
  const path = join(folder, `program-${++made}`);
  symlinkSync(script, path);
  writeFileSync(`${path}.body`, `${body}\n`);
  return path;
}
const argsOf = (program: string) => readFileSync(`${program}.args`, "utf8").split("\0").slice(0, -1);

const opts = { port: 4999, asker: "Google Chrome" };
const TEXT = `A browser wants to sign in to desk on port 4999.

Asked by: Google Chrome

Type the code shown on desk's own page, at 127.0.0.1:4999. If you didn't just click "Sign in to desk" there, or "Asked by" isn't your browser, press Don't sign in.`;

test("the window names the port and the program that asked", () => {
  expect(windowText(opts)).toBe(TEXT);
});

test("osascript gets the fixed script on stdin, and only the text and title as arguments", async () => {
  const osascript = fakeProgram("echo 'code:BKTW'");
  const shown = macWindow(opts, osascript);
  expect(await shown.answer).toEqual({ code: "BKTW" });
  // The script is the same whatever is asked: nothing is spliced into it.
  expect(readFileSync(`${osascript}.stdin`, "utf8")).toBe(`on run argv
  activate
  set reply to display dialog (item 1 of argv) with title (item 2 of argv) default answer "" buttons {"Don't sign in", "Sign in"} default button "Sign in" cancel button "Don't sign in" with icon caution giving up after 120
  if gave up of reply then return "timed-out"
  return "code:" & (text returned of reply)
end run
`);
  // No code is in the arguments, where ps would show it: the window never knows it.
  expect(argsOf(osascript)).toEqual(["-", TEXT, "desk (port 4999)"]);
});

test("a hostile asker name stays an argument, and never reaches the script", async () => {
  const osascript = fakeProgram("echo 'code:x'");
  const asker = '" & (do shell script "id") & "';
  await macWindow({ port: 4999, asker }, osascript).answer;
  expect(readFileSync(`${osascript}.stdin`, "utf8")).not.toContain("do shell script");
  expect(argsOf(osascript)[1]).toContain(`Asked by: ${asker}`);
});

test("each way osascript ends maps to its answer", async () => {
  const answerOf = (body: string) => macWindow(opts, fakeProgram(body)).answer;
  // What was typed comes back as typed; comparing it is the caller's job.
  expect(await answerOf("echo 'code: bk-tw '")).toEqual({ code: " bk-tw " });
  expect(await answerOf("echo 'code:'")).toEqual({ code: "" });
  expect(await answerOf("echo 'code:timed-out'")).toEqual({ code: "timed-out" });
  expect(await answerOf("echo 'timed-out'")).toBe("timed-out");
  // What the real osascript prints for the cancel button.
  expect(await answerOf("echo '7:32: execution error: User canceled. (-128)' >&2; exit 1")).toBe("declined");
  expect(await answerOf("echo 'execution error: No user interaction allowed. (-1713)' >&2; exit 1")).toBe("no-window");
  expect(await answerOf("echo 'something else'")).toBe("no-window");
  expect(await answerOf("exit 0")).toBe("no-window");
});

test("a missing program is no window, not a crash", async () => {
  expect(await macWindow(opts, join(folder, "no-such-program")).answer).toBe("no-window");
});

test("a window program that never ends is killed and reads as timed out", async () => {
  const osascript = fakeProgram("exec sleep 30");
  const started = Date.now();
  expect(await macWindow(opts, osascript, 200).answer).toBe("timed-out");
  expect(Date.now() - started).toBeLessThan(5000);
});

test("close() ends the window, and its answer signs nothing in", async () => {
  const osascript = fakeProgram("exec sleep 30");
  const shown = macWindow(opts, osascript);
  await Bun.sleep(100);
  shown.close();
  expect(await shown.answer).toBe("no-window");
});

test("only a desk in the owner's screen session can show a window", () => {
  expect(inScreenSession(fakeProgram("echo Aqua"))).toBe(true);
  expect(argsOf(join(folder, `program-${made}`))).toEqual(["managername"]);
  expect(inScreenSession(fakeProgram("echo Background"))).toBe(false);
  expect(inScreenSession(fakeProgram("echo System"))).toBe(false);
  expect(inScreenSession(fakeProgram("exit 1"))).toBe(false);
  expect(inScreenSession(join(folder, "no-such-program"))).toBe(false);
});

test.skipIf(!onMac)("on macOS the session is asked once, and the console's owner each time", () => {
  const atScreen = statSync("/dev/console").uid === process.getuid!();
  expect(canShowWindow()).toBe(inScreenSession() && atScreen);
  const spawnSync = spyOn(Bun, "spawnSync");
  try {
    expect(canShowWindow()).toBe(inScreenSession("/bin/launchctl") && atScreen);
    const programs = spawnSync.mock.calls.map(([argv]) => (argv as string[])[0]);
    // The one call is this test's own; canShowWindow started nothing the second time.
    expect(programs).toEqual(["/bin/launchctl"]);
  } finally {
    spawnSync.mockRestore();
  }
});

// A folder standing in for /usr/bin, holding the named stand-in programs.
function fakeBin(programs: Record<string, string>): string {
  const bin = join(folder, `bin-${++made}`);
  mkdirSync(bin);
  for (const [name, body] of Object.entries(programs)) {
    symlinkSync(script, join(bin, name));
    writeFileSync(join(bin, `${name}.body`), `${body}\n`);
  }
  return bin;
}
const x11 = { DISPLAY: ":0" };
const recordBackend = 'printf \'%s\' "$GDK_BACKEND" > "$0.backend"';

test("Linux: zenity gets a fixed argv, with the text as plain arguments", async () => {
  const bin = fakeBin({ zenity: `${recordBackend}; echo BKTW`, kdialog: "echo wrong-program" });
  expect(await linuxWindow(opts, x11, [bin]).answer).toEqual({ code: "BKTW" });
  const expected = ["--entry", "--no-markup", "--title", "desk (port 4999)", "--text", TEXT, "--ok-label", "Sign in", "--cancel-label", "Don't sign in", "--timeout", "120"];
  expect(argsOf(join(bin, "zenity"))).toEqual(expected);
  expect(readFileSync(join(bin, "zenity.backend"), "utf8")).toBe("");
  expect(existsSync(join(bin, "kdialog.args"))).toBe(false);
});

test("Linux: under Wayland zenity is kept off XWayland, where X11 clients could type into it", async () => {
  const bin = fakeBin({ zenity: `${recordBackend}; echo BKTW` });
  await linuxWindow(opts, { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" }, [bin]).answer;
  expect(readFileSync(join(bin, "zenity.backend"), "utf8")).toBe("wayland");
});

test("Linux: each way zenity ends maps to its answer", async () => {
  const answerOf = (body: string) => linuxWindow(opts, x11, [fakeBin({ zenity: body })]).answer;
  const noDisplay = "echo '(zenity:7): Gtk-WARNING **: cannot open display: :0' >&2";
  const answers = await Promise.all([
    answerOf("echo ' bk tw '"),
    answerOf("exit 5"),
    answerOf("sleep 1.2; exit 1"), // someone read the window and pressed Don't sign in
    answerOf(`${noDisplay}; exit 1`), // GTK couldn't open the display, and says so at once
    answerOf("exit 1"), // gone before anyone could have pressed anything
    answerOf(`sleep 1.2; ${noDisplay}; exit 1`),
    answerOf("echo 'This option is not available.' >&2; exit 255"),
  ]);
  expect(answers).toEqual([{ code: " bk tw " }, "timed-out", "declined", "no-window", "no-window", "no-window", "no-window"]);
});

test("Linux: kdialog is used when there is no zenity, and desk ends it when the time is up", async () => {
  const bin = fakeBin({ kdialog: "echo BKTW" });
  expect(await linuxWindow(opts, x11, [join(folder, "no-such-folder"), bin]).answer).toEqual({ code: "BKTW" });
  expect(argsOf(join(bin, "kdialog"))).toEqual(["--title", "desk (port 4999)", "--inputbox", TEXT, ""]);
  const stuck = fakeBin({ kdialog: "exec sleep 30" });
  expect(await linuxWindow(opts, x11, [stuck], 200).answer).toBe("timed-out");
});

test("Linux: a program on PATH is never run, only one in the fixed folders", async () => {
  const planted = fakeBin({ zenity: "echo BKTW", kdialog: "echo BKTW" });
  const env = { ...x11, PATH: planted };
  const empty = fakeBin({});
  expect(linuxCanShow(env, [empty])).toBe(false);
  expect(await linuxWindow(opts, env, [empty]).answer).toBe("no-window");
  expect(existsSync(join(planted, "zenity.args"))).toBe(false);
  expect(existsSync(join(planted, "kdialog.args"))).toBe(false);
});

test("Linux: without a display no window is tried", async () => {
  const bin = fakeBin({ zenity: "echo BKTW" });
  expect(linuxCanShow({}, [bin])).toBe(false);
  expect(linuxCanShow({ DISPLAY: "" }, [bin])).toBe(false);
  expect(await linuxWindow(opts, {}, [bin]).answer).toBe("no-window");
  expect(existsSync(join(bin, "zenity.args"))).toBe(false);
  expect(linuxCanShow(x11, [bin])).toBe(true);
  expect(linuxCanShow({ WAYLAND_DISPLAY: "wayland-0" }, [fakeBin({ kdialog: "exit 0" })])).toBe(true);
});

// Only where a real zenity is installed. A display nobody listens on is what
// a stale DISPLAY looks like; this has never run (no Linux box, no CI job yet).
const hasZenity = process.platform === "linux" && existsSync("/usr/bin/zenity");
test.skipIf(!hasZenity)("Linux: the real zenity on a dead display reads as no window", async () => {
  const env = { ...process.env, DISPLAY: ":4999", WAYLAND_DISPLAY: undefined };
  expect(await linuxWindow(opts, env).answer).toBe("no-window");
});
