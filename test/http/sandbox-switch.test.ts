// The sandbox's switch over HTTP: on by default; the owner's guarded route
// turns it off, after which the next command runs unsandboxed, the row shows
// loosened and YOLO is paused; nobody else can reach the route; and the
// shell's DESK_UNSANDBOXED=1 still wins for its run.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import type { GuardRail } from "../../src/permissions/guard-rails.ts";
import { sandboxStatus, threadTempDir } from "../../src/sandbox/index.ts";
import { runCommandTool } from "../../src/tools/run-command.ts";
import { startDesk } from "./server.ts";

type State = { rails: GuardRail[]; versions: string[]; sandbox: { on: boolean; shellOff: boolean } | null };
const saved = { home: config.home, unsandboxed: config.unsandboxed };
const thread = `t-sbx-http-${process.pid}`;
let home: string;
let file: string;
let desk: ReturnType<typeof startDesk>;

beforeEach(() => {
  // A fake home: the core's routes and the sandbox read permissions.json from there.
  home = realpathSync(mkdtempSync(join(tmpdir(), "desk-sbx-http-")));
  file = join(home, "permissions.json");
  Object.assign(config, { home, unsandboxed: false });
  desk = startDesk();
});
afterEach(() => {
  desk.stop();
  Object.assign(config, saved);
  rmSync(home, { recursive: true, force: true });
  rmSync(threadTempDir(thread), { recursive: true, force: true });
});

function put(body: unknown, on = desk): Promise<Response> {
  const headers = { ...on.headers, "content-type": "application/json" };
  return fetch(`http://${on.host}/api/guard-rails/sandbox`, { method: "PUT", headers, body: JSON.stringify(body) });
}
const state = async (res?: Response) => (await (res ?? (await desk.api("/api/guard-rails"))).json()) as State;
const row = (rails: GuardRail[]) => rails.find((each) => each.id === "sandbox")!;
const loosened = (rails: GuardRail[]) => rails.filter((each) => each.state === "loosened").map((each) => each.id);
const yolo = async () => (await (await desk.api("/api/yolo")).json()) as { available: boolean; reason?: string };

test("on by default for a new install", async () => {
  const shipped = await state();
  expect(shipped.sandbox).toEqual({ on: true, shellOff: false });
  expect(row(shipped.rails).state).toBe("default");
  expect(loosened(shipped.rails)).not.toContain("sandbox");
});

test("the owner turns it off: saved as a version, the next command runs unsandboxed, the row is loosened, YOLO pauses", async () => {
  const before = loosened((await state()).rails);
  const res = await put({ on: false });
  expect(res.status).toBe(200);
  const off = await state(res);
  expect(off.sandbox).toEqual({ on: false, shellOff: false });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ rules: [], sandbox: { on: false } });
  expect(row(off.rails)).toMatchObject({ state: "loosened", source: `${file}, sandbox` });
  expect(loosened(off.rails)).toEqual(["sandbox", ...before]);
  // What /api/status sends the page for its red banner.
  expect(sandboxStatus()).toEqual({ unsandboxed: true, by: "settings" });
  expect(await yolo()).toMatchObject({ available: false, reason: "YOLO needs the sandbox" });

  const ctx = { workspace: desk.deps.defaults.workspace, thread, signal: new AbortController().signal, seen: new Map() };
  const ran = await runCommandTool.run(runCommandTool.parse({ command: "echo hi" }), ctx);
  expect(ran.display).toMatchObject({ sandboxed: false, network: true });

  // Back on, as one more version the owner can undo.
  const on = await state(await put({ on: true }));
  expect(on.sandbox?.on).toBe(true);
  expect(on.versions).toHaveLength(1);
  // The command's checkpoint git, started while it was off, may still run; the status says off until it ends.
  for (let tries = 0; tries < 250 && "unsandboxed" in sandboxStatus(); tries++) await Bun.sleep(20);
  expect(sandboxStatus()).not.toHaveProperty("unsandboxed");
  expect(row((await state()).rails).state).toBe("default");
});

test("a misspelt key or a value that isn't true or false is refused and changes nothing", async () => {
  for (const body of [{ off: true }, { on: "no" }, { on: 0 }]) expect((await put(body)).status).toBe(400);
  expect((await state()).sandbox).toEqual({ on: true, shellOff: false });
});

test("a browser without the owner's session can't turn it off", async () => {
  writeFileSync(file, JSON.stringify({ rules: [] }));
  const signedOut = startDesk({ signedIn: false });
  try {
    const res = await put({ on: false }, signedOut);
    expect(res.status).toBe(401);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ rules: [] });
    expect(sandboxStatus()).not.toHaveProperty("unsandboxed");
  } finally {
    signedOut.stop();
  }
});

test("DESK_UNSANDBOXED=1 still wins for its run, and the page is told the switch can't bring the sandbox back", async () => {
  config.unsandboxed = true;
  const shell = await state();
  expect(shell.sandbox).toEqual({ on: true, shellOff: true });
  expect(row(shell.rails)).toMatchObject({ state: "loosened", source: "DESK_UNSANDBOXED=1 in the shell that started desk" });
  expect(sandboxStatus()).toEqual({ unsandboxed: true, by: "shell" });
});
