// The terminal's switch (docs/spec/terminal.md, decision 11): the `terminal`
// section of permissions.json. A terminal runs the owner's login shell
// outside the sandbox, so it is off until the owner turns it on. The file is
// the owner's (no tool or command can write it), and the only route that
// writes it is the owner's guarded Settings route, so nothing a model, tool
// or chat does can turn it on.
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { config } from "../config.ts";
import { loadRules } from "./rules.ts";

export type TerminalSetting = {
  on: boolean;
  inDevMode: boolean; // true: terminals may open while dev mode reloads the page on edits
  shell?: string; // unset: SHELL, then the login shell (src/terminal/pty.ts)
  maxRunning: number;
  scrollbackKB: number;
};

// Frozen, so no code that imports them can turn the terminal on for everyone.
export const TERMINAL_DEFAULTS: TerminalSetting = Object.freeze({ on: false, inDevMode: false, maxRunning: 6, scrollbackKB: 1024 });

// Strict, so a misspelt key is reported instead of silently doing nothing.
export const terminalSection = z.strictObject({
  on: z.boolean().optional(),
  inDevMode: z.boolean().optional(),
  shell: z.string().startsWith("/").max(1024).optional(),
  maxRunning: z.number().int().min(1).optional(),
  scrollbackKB: z.number().int().min(1).max(8192).optional(),
});

// The rest of the file belongs to rules.ts, so only `terminal` is checked here.
const ownerFile = z.object({ terminal: terminalSection.optional() });

// The setting in force. Never throws: a broken file or section gives the
// defaults, which keep the terminal off, and says why. A broken section
// doesn't stop tool calls, as broken rules do, because off is already safe.
export function loadTerminalSetting(file: string): { setting: TerminalSetting; problem?: string } {
  if (!existsSync(file)) return { setting: { ...TERMINAL_DEFAULTS } };
  // A file the rules can't read stops tool calls and can't be written from
  // Settings, so a terminal left on there could not be turned off: it reads
  // off until the whole file is readable again, as YOLO does.
  try {
    loadRules(file);
  } catch (err) {
    return { setting: { ...TERMINAL_DEFAULTS }, problem: err instanceof Error ? err.message : String(err) };
  }
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    return { setting: { ...TERMINAL_DEFAULTS }, problem: `${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const parsed = ownerFile.safeParse(json);
  if (!parsed.success) return { setting: { ...TERMINAL_DEFAULTS }, problem: `${file}: ${z.prettifyError(parsed.error)}` };
  return { setting: { ...TERMINAL_DEFAULTS, ...parsed.data.terminal } };
}

// Why no terminal may open now, if none may. In dev mode a chat's edit under
// src/web/ becomes the page's code on hot reload (B-17), and the page can
// type into a terminal, so a model's edit would be one reload from an
// unsandboxed shell: dev mode needs the owner's second switch too.
export function terminalRefusal(file: string, isDev = config.dev): string | undefined {
  const { setting, problem } = loadTerminalSetting(file);
  if (problem) return `The terminal is off, because desk can't read its settings: ${problem}`;
  if (!setting.on) return "The terminal is off. Turn it on in Settings, Terminal.";
  if (isDev && !setting.inDevMode) return "Terminals are off in dev mode unless terminal.inDevMode is on.";
  return undefined;
}
