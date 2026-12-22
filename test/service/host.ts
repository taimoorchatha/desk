// A fake machine for `desk service`: a temp HOME, and a runner that records
// systemctl, loginctl and launchctl instead of running them, so no test ever
// touches the real user's systemd or launchd.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Host } from "../../src/service/index.ts";

type Answer = { code: number; stdout: string; stderr: string };

export function fakeHost(platform: string, answers: Record<string, Partial<Answer>> = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "desk-service-")));
  const calls: string[] = [];
  const printed: string[] = [];
  const host: Host = {
    platform,
    env: { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_RUNTIME_DIR: "/run/user/501" },
    execPath: "/home/alice/.local/bin/desk",
    compiled: true,
    user: "alice",
    uid: 501,
    run: (argv) => {
      const line = argv.join(" ");
      calls.push(line);
      // The first answer whose key the command line contains; else success.
      const key = Object.keys(answers).find((part) => line.includes(part));
      return { code: 0, stdout: "", stderr: "", ...(key === undefined ? {} : answers[key]) };
    },
    print: (line) => printed.push(line),
  };
  return { home, host, calls, printed };
}

export const LINGER_ON = { "loginctl show-user": { stdout: "Linger=yes\n" } };
