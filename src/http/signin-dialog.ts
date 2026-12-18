// desk's sign-in window (docs/spec/signin.md, "The window"): a small dialog on
// the computer desk runs on, where the owner types the code their browser
// shows. desk runs the window program directly, outside the sandbox. The
// script is fixed, the text goes in as arguments, and the code is never among
// them: any process running as the owner can read desk's arguments with ps.
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { smallEnv } from "../sandbox/small-env.ts";

export type WindowAnswer = "timed-out" | "declined" | "no-window" | { code: string };
export type SignInWindow = { answer: Promise<WindowAnswer>; close(): void };
// How a window program ended, and how long it was up.
type Exit = { code: number; stdout: string; stderr: string; upMs: number };
type Env = Record<string, string | undefined>;

// By absolute path: a program found on PATH could be one a command planted,
// and desk would run it unsandboxed and believe its answer.
const OSASCRIPT = "/usr/bin/osascript";
const LAUNCHCTL = "/bin/launchctl";
// zenity and kdialog are run only from these folders, for the same reason.
const PROGRAM_FOLDERS = ["/usr/bin", "/bin"];
// What a window needs from the owner's desktop session; nothing else is passed on.
const DESKTOP_ENV = ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XDG_SESSION_TYPE", "XDG_CURRENT_DESKTOP", "XDG_DATA_DIRS"];
const WINDOW_MS = 120_000;
// The window gives up by itself after 120 s; a program still open after 125 s is stuck.
const STUCK_AFTER_MS = 125_000;

// "Sign in" is the default button, so Return sends the typed code. Stray keys
// can't produce the right code, so the default does no harm.
// `activate` brings the window to the front with keyboard focus: osascript is
// a background program, so without it the window can open behind the browser
// and the owner may type the code into the wrong app.
const APPLESCRIPT = `on run argv
  activate
  set reply to display dialog (item 1 of argv) with title (item 2 of argv) default answer "" buttons {"Don't sign in", "Sign in"} default button "Sign in" cancel button "Don't sign in" with icon caution giving up after 120
  if gave up of reply then return "timed-out"
  return "code:" & (text returned of reply)
end run
`;

// The port tells a dev desk and the real one apart.
function windowTitle(port: number): string {
  return `desk (port ${port})`;
}

// The asker's name is read from the kernel (client-process.ts), so the owner
// can match the window to the page they clicked on.
export function windowText(opts: { port: number; asker: string }): string {
  return [
    `A browser wants to sign in to desk on port ${opts.port}.`,
    `Asked by: ${opts.asker}`,
    `Type the code shown on desk's own page, at 127.0.0.1:${opts.port}. If you didn't just click "Sign in to desk" there, or "Asked by" isn't your browser, press Don't sign in.`,
  ].join("\n\n");
}

function noWindow(): SignInWindow {
  return { answer: Promise.resolve("no-window"), close() {} };
}

// Starts one window program and turns how it ends into an answer. The typed
// text leaves here only as the answer: it is never logged or kept.
function runWindow(argv: string[], script: string, stuckAfterMs: number, read: (exit: Exit) => WindowAnswer, env: Env): SignInWindow {
  const startedAt = Date.now();
  let program: Bun.Subprocess<Blob, "pipe", "pipe">;
  try {
    program = Bun.spawn(argv, { stdin: new Blob([script]), stdout: "pipe", stderr: "pipe", env });
  } catch {
    return noWindow();
  }
  let wasStuck = false;
  const stuck = setTimeout(() => {
    wasStuck = true;
    program.kill();
  }, stuckAfterMs);
  const ended = Promise.all([program.exited, new Response(program.stdout).text(), new Response(program.stderr).text()]);
  const answer = ended.then(([code, stdout, stderr]): WindowAnswer => {
    clearTimeout(stuck);
    if (wasStuck) return "timed-out";
    return read({ code, stdout, stderr, upMs: Date.now() - startedAt });
  });
  return { answer, close: () => program.kill() };
}

function readOsascript(exit: Exit): WindowAnswer {
  // -128 is AppleScript's "User canceled": the Don't sign in button.
  if (exit.code !== 0) return exit.stderr.includes("(-128)") ? "declined" : "no-window";
  const printed = exit.stdout.replace(/\n$/, "");
  if (printed === "timed-out") return "timed-out";
  if (printed.startsWith("code:")) return { code: printed.slice("code:".length) };
  return "no-window";
}

// `osascript -` reads the script from stdin, so only the text and the title
// are arguments (checked on macOS 14.4).
export function macWindow(opts: { port: number; asker: string }, osascript = OSASCRIPT, stuckAfterMs = STUCK_AFTER_MS): SignInWindow {
  const argv = [osascript, "-", windowText(opts), windowTitle(opts.port)];
  return runWindow(argv, APPLESCRIPT, stuckAfterMs, readOsascript, smallEnv());
}

// Whether desk runs in the owner's screen session. A desk started from an SSH
// login or as a launch daemon is in `Background` or `System`, and its windows
// can't reach the screen even when the owner sits at it.
export function inScreenSession(launchctl = LAUNCHCTL): boolean {
  try {
    const manager = Bun.spawnSync([launchctl, "managername"], { stdin: "ignore", stderr: "ignore", env: smallEnv() });
    return manager.stdout.toString().trim() === "Aqua";
  } catch {
    return false;
  }
}

// /dev/console belongs to the user at the screen. Under fast user switching,
// at the login window, or over SSH with nobody signed in, that isn't the owner.
function ownsConsole(): boolean {
  return statSync("/dev/console").uid === process.getuid!();
}

function findProgram(name: string, folders: string[]): string | undefined {
  return folders.map((folder) => join(folder, name)).find((path) => existsSync(path));
}

function hasDisplay(env: Env): boolean {
  return Boolean(env.DISPLAY) || Boolean(env.WAYLAND_DISPLAY);
}

export function linuxCanShow(env: Env = process.env, folders = PROGRAM_FOLDERS): boolean {
  const program = findProgram("zenity", folders) ?? findProgram("kdialog", folders);
  return hasDisplay(env) && program !== undefined;
}

// Both programs print the typed text and exit 0, and exit 1 for Don't sign in.
// But GTK and Qt also exit 1 when they can't open the display (a stale DISPLAY
// in tmux after an `ssh -X` login ended), and that must not read as someone
// pressing a button. Nobody reads the window and answers it within a second.
function readEntryWindow(exit: Exit): WindowAnswer {
  if (exit.code === 0) return { code: exit.stdout.replace(/\n$/, "") };
  // zenity's own --timeout.
  if (exit.code === 5) return "timed-out";
  const wasUp = exit.upMs >= 1000;
  const hadDisplay = !/open display/i.test(exit.stderr);
  if (exit.code === 1 && wasUp && hadDisplay) return "declined";
  return "no-window";
}

export function linuxWindow(opts: { port: number; asker: string }, env: Env = process.env, folders = PROGRAM_FOLDERS, kdialogMs = WINDOW_MS): SignInWindow {
  if (!hasDisplay(env)) return noWindow();
  const title = windowTitle(opts.port);
  const windowEnv = smallEnv(DESKTOP_ENV, env);
  const zenity = findProgram("zenity", folders);
  if (zenity !== undefined) {
    const argv = [zenity, "--entry", "--no-markup", "--title", title, "--text", windowText(opts), "--ok-label", "Sign in", "--cancel-label", "Don't sign in", "--timeout", "120"];
    // With DISPLAY also set, zenity may open through XWayland, where any X11
    // client in the session can type into the window. Wayland allows no such thing.
    const zenityEnv = env.WAYLAND_DISPLAY ? { ...windowEnv, GDK_BACKEND: "wayland" } : windowEnv;
    return runWindow(argv, "", STUCK_AFTER_MS, readEntryWindow, zenityEnv);
  }
  const kdialog = findProgram("kdialog", folders);
  if (kdialog === undefined) return noWindow();
  // kdialog has no timeout of its own, so desk ends it when the time is up.
  return runWindow([kdialog, "--title", title, "--inputbox", windowText(opts), ""], "", kdialogMs, readEntryWindow, windowEnv);
}

let screenSession: boolean | undefined;

export function canShowWindow(): boolean {
  if (process.platform !== "darwin") return linuxCanShow();
  // The session can't change while desk runs, so launchctl runs once. Who is
  // at the screen can change, and reading it starts no process.
  screenSession ??= inScreenSession();
  return screenSession && ownsConsole();
}

export function showSignInWindow(opts: { port: number; asker: string }): SignInWindow {
  return process.platform === "darwin" ? macWindow(opts) : linuxWindow(opts);
}
