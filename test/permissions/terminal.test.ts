// The terminal's switch: off with no file, the owner's values from
// permissions.json `terminal`, off with a reason when it's broken, and dev
// mode refused unless the owner's second switch is on too.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRules } from "../../src/permissions/rules.ts";
import { loadTerminalSetting, TERMINAL_DEFAULTS, terminalRefusal } from "../../src/permissions/terminal.ts";

let home: string;
let file: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "desk-terminal-"));
  file = join(home, "permissions.json");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const write = (content: unknown) => writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
const OFF = "The terminal is off. Turn it on in Settings, Terminal.";
const DEV = "Terminals are off in dev mode unless terminal.inDevMode is on.";

test("with no file the terminal is off, with the spec's caps, and the defaults can't be changed", () => {
  expect(loadTerminalSetting(file)).toEqual({ setting: { on: false, inDevMode: false, maxRunning: 6, scrollbackKB: 1024 } });
  expect(terminalRefusal(file, false)).toBe(OFF);
  expect(Object.isFrozen(TERMINAL_DEFAULTS)).toBe(true);
  // A reader that changes its copy changes only its own.
  loadTerminalSetting(file).setting.on = true;
  expect(terminalRefusal(file, false)).toBe(OFF);
});

test("the owner's values replace only the ones they name, and on opens it outside dev mode", () => {
  write({ rules: [], terminal: { on: true, shell: "/bin/zsh", maxRunning: 2 } });
  expect(loadTerminalSetting(file)).toEqual({ setting: { on: true, inDevMode: false, shell: "/bin/zsh", maxRunning: 2, scrollbackKB: 1024 } });
  expect(terminalRefusal(file, false)).toBeUndefined();
});

test("dev mode needs inDevMode as well as on, and inDevMode alone opens nothing", () => {
  write({ rules: [], terminal: { on: true } });
  expect(terminalRefusal(file, true)).toBe(DEV);
  write({ rules: [], terminal: { on: true, inDevMode: true } });
  expect(terminalRefusal(file, true)).toBeUndefined();
  write({ rules: [], terminal: { inDevMode: true } });
  expect(terminalRefusal(file, true)).toBe(OFF);
  expect(terminalRefusal(file, false)).toBe(OFF);
});

test("a broken section or file keeps the terminal off and says why, without stopping tool calls", () => {
  const broken = [
    { rules: [], terminal: { on: true, maxRuning: 9 } },
    { rules: [], terminal: { on: "yes" } },
    { rules: [], terminal: { on: true, shell: "zsh" } },
    { rules: [], terminal: { on: true, scrollbackKB: 8193 } },
    { rules: [], terminal: { on: true, maxRunning: 0 } },
  ];
  for (const content of broken) {
    write(content);
    const { setting, problem } = loadTerminalSetting(file);
    expect(setting).toEqual({ ...TERMINAL_DEFAULTS });
    expect(problem).toContain(file);
    expect(terminalRefusal(file, false)).toStartWith("The terminal is off, because desk can't read its settings:");
    expect(loadRules(file)).toEqual([]);
  }
  write("{ not json");
  expect(loadTerminalSetting(file).problem).toContain("not valid JSON");
  expect(terminalRefusal(file, false)).toContain("not valid JSON");
});

test("a file desk can't read as a whole keeps the terminal off, even with terminal.on", () => {
  // loadRules throws on both, so tool calls stop and Settings can't write the
  // file; a terminal left on there could not be turned off.
  for (const content of [{ terminal: { on: true } }, { rules: "oops", terminal: { on: true } }]) {
    write(content);
    expect(() => loadRules(file)).toThrow();
    const { setting, problem } = loadTerminalSetting(file);
    expect(setting).toEqual({ ...TERMINAL_DEFAULTS });
    expect(problem).toContain("rules");
    expect(terminalRefusal(file, false)).toStartWith("The terminal is off, because desk can't read its settings:");
  }
});
