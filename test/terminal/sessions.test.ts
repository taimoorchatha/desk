// Terminal sessions on the fake shell only, never the owner's own (docs/spec/terminal.md, "Tests").
// Flow control is checked on a stand-in PTY, so each test controls exactly what output arrives when.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { TERMINAL_DEFAULTS, type TerminalSetting } from "../../src/permissions/terminal.ts";
import type { PtyEvents } from "../../src/terminal/pty.ts";
import { createTerminals } from "../../src/terminal/sessions.ts";

// Each real test starts a Bun process, which takes seconds on a loaded machine.
setDefaultTimeout(30_000);
const FAKE = [process.execPath, join(import.meta.dir, "fake-shell.ts")];
// Not under tmpdir(), for the reason test/terminal/pty.test.ts gives.
const fakeHome = realpathSync(mkdtempSync("/tmp/desk-sessions-"));
const savedHome = process.env.HOME;
beforeAll(() => (process.env.HOME = fakeHome));
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(fakeHome, { recursive: true, force: true });
});

async function waitFor(isDone: () => boolean, what: string) {
  const deadline = Date.now() + 25_000;
  while (!isDone()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

function settingOf(change: Partial<TerminalSetting> = {}) {
  return () => ({ ...TERMINAL_DEFAULTS, on: true, ...change });
}

// A stand-in PTY: the test calls its events and reads what was written to it.
function standIn() {
  const ptys: { events: PtyEvents; written: number; closed: boolean }[] = [];
  const start = (_argv: string[], _cwd: string, _cols: number, _rows: number, events: PtyEvents) => {
    const pty = { events, written: 0, closed: false };
    ptys.push(pty);
    return { pid: 1, write: (bytes: Uint8Array | string) => (pty.written += bytes.length), resize: () => {}, close: () => (pty.closed = true) };
  };
  return { ptys, start };
}

test("the cap counts running terminals; one that exits frees its place and stays listed with its code", () => {
  const { ptys, start } = standIn();
  const terminals = createTerminals({ setting: settingOf({ maxRunning: 1 }), argv: () => FAKE, start });
  const first = terminals.create(fakeHome, 80, 24);
  if ("refused" in first) throw new Error(first.refused);
  expect(first).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), folder: fakeHome, shell: process.execPath });
  expect(terminals.create(fakeHome, 80, 24)).toEqual({
    refused: "1 terminals are running, the most at once. Close one, or raise terminal.maxRunning in Settings, Guard rails.",
  });

  ptys[0]!.events.exit(3, null);
  expect(terminals.list()).toEqual([{ id: first.id, folder: fakeHome, title: "", state: "exited", exitCode: 3, startedAt: expect.any(Number) }]);
  expect("id" in terminals.create(fakeHome, 80, 24)).toBe(true);
  expect(terminals.list().map((terminal) => terminal.state)).toEqual(["exited", "running"]);
});

test("closing hangs up the PTY and forgets the terminal; endAll ends every one", () => {
  const { ptys, start } = standIn();
  const terminals = createTerminals({ setting: settingOf(), argv: () => FAKE, start });
  const ids = [0, 1, 2].map(() => (terminals.create(fakeHome, 80, 24) as { id: string }).id);

  expect(terminals.close(ids[0]!)).toBe(true);
  expect(ptys[0]!.closed).toBe(true);
  expect(terminals.close(ids[0]!)).toBe(false);
  expect(terminals.list().map((terminal) => terminal.id)).toEqual(ids.slice(1));

  terminals.endAll();
  expect(ptys.map((pty) => pty.closed)).toEqual([true, true, true]);
  expect(terminals.list()).toEqual([]);
});
