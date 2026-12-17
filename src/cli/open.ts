// `desk open` (docs/spec/hosted.md, VA1), and openInBrowser, the one way desk
// hands a sign-in link to the browser. A link's code signs a browser in, so it
// never goes into a process's arguments: `ps` shows those to every user on
// macOS, and /proc does on Linux (docs/security/audit.md, A1-4).
import { linkSocketPath, requestLink } from "../http/link.ts";

// By absolute path, so a program planted on desk's PATH can't stand in (A1-3).
const OSASCRIPT = "/usr/bin/osascript";
// The only shape ever opened. It has no quote or backslash, so it can sit
// inside the script's string as it is.
const SIGN_IN = /^http:\/\/127\.0\.0\.1:\d+\/setup\?code=[0-9a-f]{64}$/;
// osascript gets a fixed PATH and these, never desk's whole environment,
// which may hold the model key.
const KEPT_ENV = ["HOME", "USER", "LOGNAME", "TMPDIR"];
const OPEN_MS = 10_000;

function smallEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: "/usr/bin:/bin" };
  for (const name of KEPT_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

// Says whether the browser was given the link. On macOS osascript reads it on
// stdin and launchd opens it, so the browser is never desk's child, which the
// peer check would refuse. Linux has no opener that takes a link other than as
// an argument, so there the caller prints it for the owner instead.
export async function openInBrowser(url: string, platform = process.platform, osascript = OSASCRIPT): Promise<boolean> {
  const canOpen = platform === "darwin" && SIGN_IN.test(url);
  if (!canOpen) return false;
  const script = `open location "${url}"\n`;
  try {
    const opener = Bun.spawn([osascript, "-"], { stdin: new Blob([script]), stdout: "ignore", stderr: "ignore", env: smallEnv(), timeout: OPEN_MS });
    return (await opener.exited) === 0;
  } catch {
    return false;
  }
}

// A desk that has just started answers /setup with 503 until it is ready, and
// a tab opened then would only say so. Without a code, /setup uses nothing up.
async function untilReady(origin: string, tries = 40) {
  for (let attempt = 1; attempt <= tries; attempt++) {
    const answer = await fetch(`${origin}/setup`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (answer !== null && answer.status !== 503) return;
    await Bun.sleep(250);
  }
}

// A fresh link from the desk running on `home`, opened in the browser, or
// printed where it can't be (Linux, or DESK_NO_OPEN=1).
export async function runOpen(home: string, mayOpen: boolean, print = console.log, open = openInBrowser) {
  const link = (await requestLink(linkSocketPath(home))).trim();
  if (!SIGN_IN.test(link)) throw new Error("the running desk gave no sign-in link; try again in a moment");
  await untilReady(new URL(link).origin);
  if (mayOpen && (await open(link))) return print("desk: opened desk in your browser, signed in");
  print(`Open this in your browser. It works once, within 10 minutes:\n  ${link}`);
}
