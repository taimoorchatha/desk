// The third way in (cloud.md, Increment 2): with no desk on the laptop, the
// owner opens this box's desk through a plain ssh tunnel. This says what to
// run there, which host keys ssh must show, and gives a fresh sign-in link.
// It never suggests turning host-key checking off.
import { hostname, userInfo } from "node:os";
import { requestLink } from "../http/link.ts";
import { parseDest } from "../machines/dest.ts";
import { type HostKey, hostKeys } from "./host-keys.ts";

const SETUP_LINK = /^http:\/\/127\.0\.0\.1:\d+\/setup\?code=[0-9a-f]+$/;

function keyStep(keys: HostKey[]): string[] {
  if (keys.length === 0) {
    return ["2. The first time, ssh shows this machine's key. desk couldn't read it from /etc/ssh, so check it", "   here with `ssh-keygen -lf` and the key's .pub file before you answer yes."];
  }
  return [
    "2. The first time, ssh shows this machine's key. It must be one of:",
    ...keys.map((key) => `     ${key.type.padEnd(9)}${key.fingerprint}`),
    "   If ssh shows anything else, answer no: something may be in the middle.",
  ];
}

// `hostname` is only this box's own name; the laptop may call it something else.
// It is printed into a command the owner pastes, so a name that isn't a plain
// [user@]host (spaces, quotes, `;`) is replaced by a placeholder to fill in.
function pastedDest(user: string, host: string): string {
  try {
    return parseDest(`${user}@${host}`).text;
  } catch {
    return "USER@HOST";
  }
}

export function tunnelText(link: string, user = userInfo().username, host = hostname(), keys: HostKey[] = hostKeys()): string {
  const port = new URL(link).port;
  const dest = pastedDest(user, host);
  return [
    `desk here listens on 127.0.0.1:${port} only. To open it from your laptop:`,
    "1. On your laptop, run this and leave it open (use the name you ssh to):",
    `     ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:${port}:127.0.0.1:${port} ${dest}`,
    ...keyStep(keys),
    "3. Then open this in your laptop's browser. It works once, within 10 minutes:",
    `     ${link}`,
    `If your laptop runs desk, \`desk remote add ${dest}\` does all of this for you.`,
  ].join("\n");
}

// A service that has just started may not answer on its link socket yet, and
// one being reinstalled on a new port may still answer from the old process.
export async function tunnelTextWhenUp(socketPath: string, port: number, tries = 20): Promise<string> {
  for (let attempt = 1; attempt <= tries; attempt++) {
    const link = (await requestLink(socketPath).catch(() => "")).trim();
    const isServiceLink = SETUP_LINK.test(link) && new URL(link).port === String(port);
    if (isServiceLink) return tunnelText(link);
    await Bun.sleep(500);
  }
  return "desk: the service is still starting; run `desk link --tunnel` in a moment for how to open it from your laptop";
}
