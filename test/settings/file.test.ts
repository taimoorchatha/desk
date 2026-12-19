import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveDefaults, effortFor, enabledTools, listVersions, readSettings, restoreVersion, writeSettings } from "../../src/settings/file.ts";
import type { ToolDef } from "../../src/types.ts";

const builtin = { title: "New thread", model: "claude-opus-5-5", effort: "medium" as const, system: "Be brief.", workspace: "/work" };
let home: string;
let file: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "desk-settings-"));
  file = join(home, "settings.json");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

test("no file gives the built-in defaults and no problem", () => {
  const { settings, problem } = readSettings(file);
  expect(problem).toBeUndefined();
  expect(effectiveDefaults(settings, builtin)).toEqual({ ...builtin, efforts: {}, followLastModel: true });
});

test("a file's fields replace only the defaults they name", () => {
  writeFileSync(file, JSON.stringify({ defaults: { model: "claude-b", workspace: "~/code" } }));
  const defaults = effectiveDefaults(readSettings(file).settings, builtin);
  expect(defaults).toEqual({ ...builtin, model: "claude-b", workspace: "~/code", efforts: {}, followLastModel: true });
});

test("a broken file gives the built-in defaults and says what is wrong", () => {
  writeFileSync(file, "{ not json");
  expect(readSettings(file).problem).toContain("not valid JSON");
  writeFileSync(file, JSON.stringify({ defaults: { effort: "huge" } }));
  const { settings, problem } = readSettings(file);
  expect(problem).toContain("effort");
  expect(effectiveDefaults(settings, builtin)).toEqual({ ...builtin, efforts: {}, followLastModel: true });
});

test("an effort per model wins over the default effort", () => {
  const defaults = { ...builtin, effort: "low" as const, efforts: { "claude-b": "max" as const } };
  expect(effortFor(defaults, "claude-b", ["low", "high", "max"])).toBe("max");
  expect(effortFor(defaults, "claude-a", ["low", "high", "max"])).toBe("low");
});

test("a level the model doesn't take falls back to high, if it takes high", () => {
  const defaults = { ...builtin, effort: "max" as const, efforts: {} };
  expect(effortFor(defaults, "claude-a", ["low", "medium", "high"])).toBe("high");
  expect(effortFor(defaults, "claude-a", ["low"])).toBe("max");
  expect(effortFor(defaults, "claude-a", [])).toBe("max");
  expect(effortFor(defaults, "claude-a", undefined)).toBe("max");
});

test("a write keeps unknown keys and leaves the file readable only by the owner", () => {
  writeSettings(file, { defaults: { model: "claude-b" }, disabledTools: ["run_command"] });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ defaults: { model: "claude-b" }, disabledTools: ["run_command"] });
  expect(readSettings(file).settings).toEqual({ defaults: { model: "claude-b" }, disabledTools: ["run_command"] });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(existsSync(`${file}.tmp`)).toBe(false);
});

test("a write saves the file as it was first, and restore brings it back", () => {
  writeSettings(file, { defaults: { model: "claude-a" } }, new Date("2026-12-16T10:00:00.000Z"));
  expect(listVersions(file)).toEqual([]);
  writeSettings(file, { defaults: { model: "claude-b" } }, new Date("2026-12-16T11:00:00.000Z"));
  expect(listVersions(file)).toEqual(["2026-12-16T11:00:00.000Z"]);

  expect(restoreVersion(file, "2026-12-16T11:00:00.000Z", new Date("2026-12-16T12:00:00.000Z"))).toBe(true);
  expect(readSettings(file).settings).toEqual({ defaults: { model: "claude-a" } });
  // The restore itself can be undone: the file it replaced is a version too.
  expect(listVersions(file)).toEqual(["2026-12-16T12:00:00.000Z", "2026-12-16T11:00:00.000Z"]);
});

test("restore refuses a stamp that isn't a saved version", () => {
  writeSettings(file, {});
  expect(restoreVersion(file, "2026-12-16T11:00:00.000Z")).toBe(false);
  expect(restoreVersion(file, "../settings")).toBe(false);
});

test("two writes in one millisecond keep a version each, and only the last 50 are kept", () => {
  const now = new Date("2026-12-16T10:00:00.000Z");
  for (let i = 0; i < 53; i++) writeSettings(file, { defaults: { title: `t${i}` } }, now);
  const versions = listVersions(file);
  expect(versions.length).toBe(50);
  expect(versions[0]).toBe("2026-12-16T10:00:00.051Z");
  expect(versions.at(-1)).toBe("2026-12-16T10:00:00.002Z");
});

test("a disabled tool is left out, and a name desk doesn't have is ignored", () => {
  const tools = [{ name: "read_file" }, { name: "run_command" }] as ToolDef[];
  writeFileSync(file, JSON.stringify({ disabledTools: ["run_command", "gone_tool"], disabledPackages: ["peers"] }));
  const { settings, problem } = readSettings(file);
  expect(problem).toBeUndefined();
  expect(enabledTools(settings, tools).map((tool) => tool.name)).toEqual(["read_file"]);
  expect(settings.disabledPackages).toEqual(["peers"]);
  expect(enabledTools({}, tools)).toEqual(tools);
});

test("a disabledTools that isn't a list of names is a problem, and every tool stays on", () => {
  writeFileSync(file, JSON.stringify({ disabledTools: "run_command" }));
  const { settings, problem } = readSettings(file);
  expect(problem).toContain("disabledTools");
  expect(enabledTools(settings, [{ name: "run_command" }] as ToolDef[])).toHaveLength(1);
});

test("the agents section is read with the file, and a broken one is a problem like any other", () => {
  writeFileSync(file, JSON.stringify({ agents: { kiro: { on: true, path: "/opt/kiro-cli" }, maxLive: 2 } }));
  const read = readSettings(file);
  expect(read.problem).toBeUndefined();
  expect(read.settings.agents).toEqual({ kiro: { on: true, path: "/opt/kiro-cli" }, maxLive: 2 });
  for (const agents of [{ kiro: { on: "yes" } }, { maxLive: 0 }, { codex: { path: "" } }]) {
    writeFileSync(file, JSON.stringify({ agents }));
    const { settings, problem } = readSettings(file);
    expect(settings).toEqual({});
    expect(problem).toContain("agents");
  }
});
