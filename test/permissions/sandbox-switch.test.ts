// The sandbox's switch in Settings: on with no file, off only through the
// `sandbox` section of the owner's permissions.json, on again when desk can't
// read it, and DESK_UNSANDBOXED=1 winning for its run. Off, commands take the
// same path as DESK_UNSANDBOXED=1. No tool or sandboxed command can write it.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { guardRailState } from "../../src/permissions/guard-rails.ts";
import { loadSandboxSwitch } from "../../src/permissions/sandbox-switch.ts";
import { isYoloOffered } from "../../src/awareness/notes.ts";
import { YOLO_DEFAULTS } from "../../src/permissions/rules.ts";
import { defaultPolicy, killTree, launchArgv, sandboxAvailable, sandboxedSpawn, sandboxStatus, startedUnsandboxed, threadTempDir, unsandboxedBy } from "../../src/sandbox/index.ts";
import { editFileTool } from "../../src/tools/edit-file.ts";
import { runTool } from "../../src/tools/registry.ts";
import { runCommandTool } from "../../src/tools/run-command.ts";
import { writeFileTool } from "../../src/tools/write-file.ts";
import type { ToolCtx, ToolDef } from "../../src/types.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const saved = { home: config.home, unsandboxed: config.unsandboxed };
const thread = `t-sbxswitch-${process.pid}`;
let home: string;
let file: string;
let ws: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "desk-sbxswitch-home-")));
  ws = realpathSync(mkdtempSync(join(tmpdir(), "desk-sbxswitch-ws-")));
  file = join(home, "permissions.json");
  Object.assign(config, { home, unsandboxed: false });
});
afterEach(() => {
  Object.assign(config, saved);
  rmSync(home, { recursive: true, force: true });
  rmSync(ws, { recursive: true, force: true });
  rmSync(threadTempDir(thread), { recursive: true, force: true });
});

const write = (content: unknown) => writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
const rail = () => guardRailState({ permissionsFile: file, settingsFile: join(home, "settings.json") }).find((row) => row.id === "sandbox")!;
const ctx = (): ToolCtx => ({ workspace: ws, thread, signal: new AbortController().signal, seen: new Map() });
const call = (def: ToolDef, input: unknown) => runTool([def], { name: def.name, input }, ctx());
const command = (text: string) => runCommandTool.run(runCommandTool.parse({ command: text }), ctx());

test("the sandbox is on by default, with no file and with a file that doesn't mention it", () => {
  expect(loadSandboxSwitch(file)).toEqual({ on: true });
  expect(unsandboxedBy()).toBeUndefined();
  write({ rules: [] });
  expect(loadSandboxSwitch(file)).toEqual({ on: true });
  expect(unsandboxedBy()).toBeUndefined();
  expect(rail().state).toBe("default");
});

test("sandbox.on false turns it off for the next call, and the guard-rail row says it's loosened and where", () => {
  write({ rules: [], sandbox: { on: false } });
  expect(unsandboxedBy()).toBe("settings");
  expect(sandboxStatus()).toEqual({ unsandboxed: true, by: "settings" });
  expect(rail()).toMatchObject({ state: "loosened", detail: "Off: commands run with no sandbox, as you.", source: `${file}, sandbox` });
  expect(rail().howToChange).toContain(`"Run commands in the sandbox"`);
  write({ rules: [], sandbox: { on: true } });
  expect(sandboxStatus()).not.toHaveProperty("unsandboxed");
});

// An agent, the browser host or a local server outlives the switch turned back on; until it ends, nothing says "on".
test("back on while a program started with it off still runs: status, row and YOLO stay off until it ends", async () => {
  write({ rules: [], sandbox: { on: false } });
  const child = sandboxedSpawn(["/bin/sh", "-c", "sleep 30"], defaultPolicy(ws, threadTempDir(thread), false), { cwd: ws, env: {} });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    expect(startedUnsandboxed(child.pid)).toBe(true);
    write({ rules: [], sandbox: { on: true } });
    expect(unsandboxedBy()).toBeUndefined();
    expect(sandboxStatus()).toEqual({ unsandboxed: true, by: "still-running" });
    expect(isYoloOffered(() => YOLO_DEFAULTS)).toBe(false);
    expect(rail()).toMatchObject({ state: "loosened", source: `${file}, sandbox` });
    expect(rail().detail).toContain("programs started while it was off still run with no sandbox");
  } finally {
    killTree(child.pid!);
    await exited;
  }
  expect(sandboxStatus()).toEqual({ kind: sandboxAvailable() ?? null });
  expect(startedUnsandboxed(child.pid)).toBe(false);
});

test("a switch desk can't read keeps the sandbox on and says why", () => {
  write({ rules: [], sandbox: { on: "no" } });
  expect(loadSandboxSwitch(file).on).toBe(true);
  expect(unsandboxedBy()).toBeUndefined();
  write({ rules: [], sandbox: { of: false } });
  expect(loadSandboxSwitch(file)).toMatchObject({ on: true, problem: expect.stringContaining("of") });
  expect(rail().detail).toContain("desk can't read its switch, so it stays on");
  // A file the rules can't read can't be fixed from Settings, so it reads on too.
  write("{ broken");
  expect(loadSandboxSwitch(file).on).toBe(true);
  write({ sandbox: { on: false } });
  expect(loadSandboxSwitch(file).on).toBe(true);
});

test("DESK_UNSANDBOXED=1 wins for its run, whatever the switch says", () => {
  config.unsandboxed = true;
  expect(sandboxStatus()).toEqual({ unsandboxed: true, by: "shell" });
  write({ rules: [], sandbox: { on: false } });
  expect(unsandboxedBy()).toBe("shell");
  expect(rail().source).toBe("DESK_UNSANDBOXED=1 in the shell that started desk");
});

test("off, a command's argv is DESK_UNSANDBOXED=1's: nice and the command, no sandbox", () => {
  const policy = defaultPolicy(ws, threadTempDir(thread), false);
  config.unsandboxed = true;
  const shell = launchArgv(["/bin/true"], policy, ws, "seatbelt");
  config.unsandboxed = false;
  write({ rules: [], sandbox: { on: false } });
  expect(launchArgv(["/bin/true"], policy, ws, "seatbelt")).toEqual(shell);
  expect(shell.command.slice(-1)).toEqual(["/bin/true"]);
  write({ rules: [] });
  expect(launchArgv(["/bin/true"], policy, ws, "seatbelt").command).not.toEqual(shell.command);
});

test("the next command after the switch goes off runs with no sandbox, and says so", async () => {
  if (skipWithoutSandbox(sandboxAvailable() !== undefined)) return;
  // desk's data folder is hidden from a sandboxed command, so writing there shows which way it ran.
  const probe = join(home, "probe");
  const sandboxed = await command(`echo ran > ${probe}`);
  expect(sandboxed.display).toMatchObject({ sandboxed: true, network: false });
  expect(existsSync(probe)).toBe(false);
  write({ rules: [], sandbox: { on: false } });
  const open = await command(`echo ran > ${probe}`);
  expect(open.display).toMatchObject({ sandboxed: false, network: true });
  expect(readFileSync(probe, "utf8")).toBe("ran\n");
});

test("no tool and no sandboxed command can turn it off", async () => {
  write({ rules: [] });
  const off = JSON.stringify({ rules: [], sandbox: { on: false } });
  // A chat's folder can't hold desk's data folder, so the file tools refuse it as outside.
  const written = await call(writeFileTool, { path: file, content: off });
  expect(written.status).toBe("error");
  const edited = await call(editFileTool, { path: file, old_text: "[]", new_text: `[], "sandbox": {"on": false}` });
  expect(edited.status).toBe("error");
  expect(unsandboxedBy()).toBeUndefined();
  if (skipWithoutSandbox(sandboxAvailable() !== undefined)) return;
  await command(`printf '%s' '${off}' > ${file}`);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ rules: [] });
  expect(unsandboxedBy()).toBeUndefined();
});
