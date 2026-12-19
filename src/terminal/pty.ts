// The owner's shell on a pseudo-terminal, outside desk's sandbox
// (docs/spec/terminal.md, decision 1, owner-approved 2026-12-18). It is the
// owner's own terminal in a tab, not a program desk runs for the model, so it
// gets the owner's files, Keychain and network. This is the one place desk
// starts it: test/sandbox/audit.test.ts allows exactly the spawn line below.
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { terminalEnv } from "./env.ts";

export type PtyEvents = {
  data: (bytes: Uint8Array) => void;
  // Everything written so far has reached the program (test/terminal/pty.test.ts
  // shows it fires once per write that had to wait).
  drain: () => void;
  // The program's own exit, never the PTY's.
  exit: (code: number | null, signal: string | null) => void;
};

export type Pty = {
  pid: number;
  write: (bytes: Uint8Array | string) => void;
  resize: (cols: number, rows: number) => void;
  close: () => void;
};

const KILL_AFTER_MS = 3000;
const DEFAULT_SHELL = process.platform === "darwin" ? "/bin/zsh" : "/bin/bash";

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// The owner's login shell: terminal.shell from permissions.json if set, else
// SHELL, else the user database's, else the platform's. `-l` (zsh, bash and
// fish all take it) so the owner's profile sets up PATH and the rest.
export function loginShell(configured?: string, shells = readFileSync("/etc/shells", "utf8")): string[] {
  const shell = configured || process.env.SHELL || userInfo().shell || DEFAULT_SHELL;
  const isListed = shells.split("\n").some((line) => line.trim() === shell);
  const isUsable = shell.startsWith("/") && isListed && isExecutableFile(shell);
  if (!isUsable) throw new Error(`${shell} can't be the terminal's shell: it must be an absolute path to a program listed in /etc/shells.`);
  return [shell, "-l"];
}

export function startPty(argv: string[], cwd: string, cols: number, rows: number, events: PtyEvents, killAfterMs = KILL_AFTER_MS): Pty {
  const env = terminalEnv();
  const terminal = { cols, rows, data: (_pty: unknown, bytes: Uint8Array) => events.data(bytes), drain: () => events.drain() };
  const proc = Bun.spawn(argv, { cwd, env, terminal });
  const pty = proc.terminal!;
  // Bun types signalCode as a name or a number; it is a name, such as "SIGHUP".
  proc.exited.then(() => events.exit(proc.exitCode, proc.signalCode === null ? null : String(proc.signalCode)));

  // Closing the PTY hangs up the shell's session, as closing a window in any
  // terminal app does. A shell that ignores the hangup is killed, but not its
  // group, so a program the owner meant to keep (nohup, tmux) keeps running.
  function close() {
    pty.close();
    const kill = setTimeout(() => proc.kill("SIGKILL"), killAfterMs);
    proc.exited.then(() => clearTimeout(kill));
  }

  return { pid: proc.pid, write: (bytes) => pty.write(bytes), resize: (newCols, newRows) => pty.resize(newCols, newRows), close };
}
