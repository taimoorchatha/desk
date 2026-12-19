// The running terminals (docs/spec/terminal.md, decision 4): each one's PTY,
// its ring of recent output, and at most one attached page. Only
// src/http/terminals.ts may import this; it checks the guard and the switch
// and parses the page's frames, so everything here trusts its caller.
import { randomBytes } from "node:crypto";
import type { TerminalSetting } from "../permissions/terminal.ts";
import { loginShell, type Pty, startPty } from "./pty.ts";
import { Screen } from "./screen.ts";

export type TerminalInfo = { id: string; folder: string; title: string; state: "running" | "exited"; exitCode?: number; startedAt: number };

type Terminal = {
  id: string;
  folder: string;
  startedAt: number;
  pty: Pty;
  screen: Screen;
  cols: number;
  rows: number;
  exit?: { code: number | null; signal: string | null };
};

export type TerminalsOptions = {
  setting: () => TerminalSetting;
  // The program to run; tests give the fake shell, never the owner's.
  argv?: (shell?: string) => string[];
  start?: typeof startPty;
};

export function createTerminals(options: TerminalsOptions) {
  const argvFor = options.argv ?? loginShell;
  const start = options.start ?? startPty;
  const terminals = new Map<string, Terminal>();

  function output(id: string, bytes: Uint8Array): void {
    const terminal = terminals.get(id);
    if (!terminal) return;
    terminal.screen.write(bytes);
  }

  function exited(id: string, code: number | null, signal: string | null): void {
    const terminal = terminals.get(id);
    if (!terminal) return;
    terminal.exit = { code, signal };
  }

  function create(folder: string, cols: number, rows: number): { id: string; folder: string; shell: string } | { refused: string } {
    const setting = options.setting();
    const running = [...terminals.values()].filter((terminal) => !terminal.exit).length;
    if (running >= setting.maxRunning) {
      return { refused: `${setting.maxRunning} terminals are running, the most at once. Close one, or raise terminal.maxRunning in Settings, Guard rails.` };
    }
    const argv = argvFor(setting.shell);
    const id = randomBytes(16).toString("hex");
    const events = { data: (bytes: Uint8Array) => output(id, bytes), drain: () => {}, exit: (code: number | null, signal: string | null) => exited(id, code, signal) };
    const pty = start(argv, folder, cols, rows, events);
    terminals.set(id, { id, folder, startedAt: Date.now(), pty, screen: new Screen(setting.scrollbackKB * 1024), cols, rows });
    return { id, folder, shell: argv[0]! };
  }

  function list(): TerminalInfo[] {
    return [...terminals.values()].map((terminal) => {
      const info: TerminalInfo = { id: terminal.id, folder: terminal.folder, title: terminal.screen.title, state: terminal.exit ? "exited" : "running", startedAt: terminal.startedAt };
      const code = terminal.exit?.code;
      if (typeof code === "number") info.exitCode = code;
      return info;
    });
  }

  // Closing the PTY hangs up the shell; pty.ts kills it if it ignores that.
  function close(id: string): boolean {
    const terminal = terminals.get(id);
    if (!terminal) return false;
    terminals.delete(id);
    if (!terminal.exit) terminal.pty.close();
    return true;
  }

  // Switched off, or "Sign out everywhere".
  function endAll(): void {
    for (const id of [...terminals.keys()]) close(id);
  }

  return { create, list, close, endAll };
}
