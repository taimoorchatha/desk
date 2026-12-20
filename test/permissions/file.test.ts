// permissions.json is written only through writePermissions, by the owner's
// routes: every write keeps a version first, and any version can be restored.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Glob } from "bun";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEnvFileRoutes } from "../../src/http/env-files.ts";
import { createPeerRoutes } from "../../src/http/peers.ts";
import { listPermissionVersions, restorePermissions, writePermissions } from "../../src/permissions/file.ts";
import { loadPeerMode, loadRules } from "../../src/permissions/rules.ts";
import { startDesk } from "../http/server.ts";

const deny = { tool: "run_command", match: "rm *", effect: "deny" };
let home: string;
let file: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "desk-permfile-"));
  file = join(home, "permissions.json");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const saved = () => JSON.parse(readFileSync(file, "utf8"));
const at = (ms: number) => new Date(Date.UTC(2026, 11, 16, 9, 0, 0, ms));

test("a first write starts a valid rules file, readable only by the owner, with no version", () => {
  writePermissions(file, (owner) => ({ ...owner, readEnvFiles: { "/w1": true } }));
  expect(saved()).toEqual({ rules: [], readEnvFiles: { "/w1": true } });
  expect(loadRules(file)).toEqual([]);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(existsSync(`${file}.tmp`)).toBe(false);
  expect(listPermissionVersions(file)).toEqual([]);
});

test("a write keeps the rules and keys desk doesn't know, and tightens the file's mode", () => {
  const before = { rules: [deny], yolo: { capTokens: 5 }, note: "mine" };
  writeFileSync(file, JSON.stringify(before), { mode: 0o644 });
  writePermissions(file, (owner) => ({ ...owner, peers: { mode: "own_rules" } }));
  expect(saved()).toEqual({ ...before, peers: { mode: "own_rules" } });
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

test("a write keeps the file as it was as a version first, and restore brings it back", () => {
  const original = JSON.stringify({ rules: [deny] });
  writeFileSync(file, original);
  writePermissions(file, (owner) => ({ ...owner, rules: [] }), at(1));
  const [stamp] = listPermissionVersions(file);
  expect(stamp).toBe("2026-12-16T09:00:00.001Z");
  const version = join(home, "history", "permissions", `${stamp}.json`);
  expect(readFileSync(version, "utf8")).toBe(original);
  expect(statSync(version).mode & 0o777).toBe(0o600);
  expect(loadRules(file)).toEqual([]);

  expect(restorePermissions(file, stamp!, at(1))).toBe(true);
  expect(readFileSync(file, "utf8")).toBe(original);
  // The restore is a write too, so it can be undone; same millisecond, later stamp.
  expect(listPermissionVersions(file)).toEqual(["2026-12-16T09:00:00.002Z", "2026-12-16T09:00:00.001Z"]);
});

test("only a stamp in the saved list restores", () => {
  writeFileSync(join(home, "evil.json"), JSON.stringify({ rules: [] }));
  writeFileSync(file, JSON.stringify({ rules: [deny] }));
  writePermissions(file, (owner) => owner);
  expect(restorePermissions(file, "../../evil")).toBe(false);
  expect(restorePermissions(file, "2020-01-01T00:00:00.000Z")).toBe(false);
  expect(loadRules(file)).toHaveLength(1);
});

test("50 versions are kept, the newest ones", () => {
  writeFileSync(file, JSON.stringify({ rules: [] }));
  for (let i = 0; i < 53; i++) writePermissions(file, (owner) => ({ ...owner, count: i }), at(i));
  const versions = listPermissionVersions(file);
  expect(versions).toHaveLength(50);
  expect(versions[0]).toBe("2026-12-16T09:00:00.052Z");
  expect(versions.at(-1)).toBe("2026-12-16T09:00:00.003Z");
});

test("a broken file is left alone by a write, and a restore replaces it but keeps it", () => {
  writeFileSync(file, JSON.stringify({ rules: [deny] }));
  writePermissions(file, (owner) => ({ ...owner, note: 1 }), at(1));
  writeFileSync(file, "{ broken");
  expect(() => writePermissions(file, (owner) => owner, at(2))).toThrow("not valid JSON");
  expect(readFileSync(file, "utf8")).toBe("{ broken");
  expect(listPermissionVersions(file)).toHaveLength(1);

  expect(restorePermissions(file, "2026-12-16T09:00:00.001Z", at(3))).toBe(true);
  expect(loadRules(file)).toEqual([deny as any]);
  // The broken text was kept as a version, but desk won't put it back in place.
  const brokenStamp = listPermissionVersions(file)[0]!;
  expect(() => restorePermissions(file, brokenStamp, at(4))).toThrow("Nothing was written");
  expect(loadRules(file)).toEqual([deny as any]);
});

test("a change that would leave a file desk can't load writes nothing", () => {
  writeFileSync(file, JSON.stringify({ rules: [deny] }));
  const bad = () => writePermissions(file, (owner) => ({ ...owner, rules: [{ tool: "", effect: "sometimes" }] }));
  expect(bad).toThrow("Nothing was written");
  expect(saved()).toEqual({ rules: [deny] });
  expect(existsSync(`${file}.tmp`)).toBe(false);
  expect(listPermissionVersions(file)).toEqual([]);
});

// The owner may keep the file elsewhere (a dotfiles repo) and link to it. A
// write that swapped the link for a file would leave desk reading a copy, and
// a deny the owner adds to the real file afterwards would never load.
test("a permissions.json that is a link is written through it, and stays a link", () => {
  const dotfiles = mkdtempSync(join(tmpdir(), "desk-permfile-dotfiles-"));
  const real = join(dotfiles, "permissions.json");
  const original = JSON.stringify({ rules: [] });
  try {
    writeFileSync(real, original);
    symlinkSync(real, file);
    writePermissions(file, (owner) => ({ ...owner, readEnvFiles: { "/w1": true } }), at(1));
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf8"))).toEqual({ rules: [], readEnvFiles: { "/w1": true } });
    expect(existsSync(`${file}.tmp`)).toBe(false);
    // The version is kept beside the link, in DESK_HOME, not in the dotfiles repo.
    const [stamp] = listPermissionVersions(file);
    expect(readFileSync(join(home, "history", "permissions", `${stamp}.json`), "utf8")).toBe(original);

    expect(restorePermissions(file, stamp!, at(2))).toBe(true);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe(original);

    writeFileSync(real, JSON.stringify({ rules: [deny] }));
    expect(loadRules(file)).toEqual([deny as any]);
  } finally {
    rmSync(dotfiles, { recursive: true, force: true });
  }
});

test("a change that would not load leaves a linked file and its link alone", () => {
  const real = join(home, "real.json");
  writeFileSync(real, JSON.stringify({ rules: [deny] }));
  symlinkSync(real, file);
  const bad = () => writePermissions(file, (owner) => ({ ...owner, rules: [{ tool: "", effect: "sometimes" }] }));
  expect(bad).toThrow("Nothing was written");
  expect(lstatSync(file).isSymbolicLink()).toBe(true);
  expect(JSON.parse(readFileSync(real, "utf8"))).toEqual({ rules: [deny] });
});

test("the .env and peers switches in Settings each keep a version the owner can restore", async () => {
  const original = JSON.stringify({ rules: [deny] });
  writeFileSync(file, original);
  const routes = (guard: any, deps: any) => ({
    ...createEnvFileRoutes({ guard, permissionsFile: file }),
    ...createPeerRoutes({ ...deps, guard, permissionsFile: file }),
  });
  const desk = startDesk({ extraRoutes: routes });
  const put = (path: string, body: unknown) =>
    fetch(`http://${desk.host}${path}`, { method: "PUT", headers: { ...desk.headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    expect((await put("/api/settings/env-files", { workspace: "/w1", on: true })).status).toBe(200);
    expect((await put("/api/settings/peers", { mode: "own_rules", workspace: "/w1" })).status).toBe(200);
    expect(saved()).toEqual({ rules: [deny], readEnvFiles: { "/w1": true }, peers: { workspaces: { "/w1": "own_rules" } } });
    const versions = listPermissionVersions(file);
    expect(versions).toHaveLength(2);
    expect(restorePermissions(file, versions[1]!)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(loadPeerMode(file, "/w1")).toBe("ask");
  } finally {
    desk.stop();
  }
});

// A tool that could write the file, or restore an older one, could loosen a
// guard rail for the model. Only these files, all owner routes, may.
test("nothing but the owner's routes writes or restores permissions.json", async () => {
  // src/http/memory.ts: the owner's without-asking switch (docs/spec/memory.md, MME).
  const allowed = ["src/permissions/file.ts", "src/http/env-files.ts", "src/http/peers.ts", "src/http/guard-rails.ts", "src/http/memory.ts"];
  const callers: string[] = [];
  for await (const path of new Glob("src/**/*.{ts,tsx}").scan(".")) {
    const source = await Bun.file(path).text();
    if (/writePermissions|restorePermissions|permissions\/file\.ts/.test(source)) callers.push(path);
  }
  expect(callers.filter((path) => !allowed.includes(path))).toEqual([]);
  expect(callers).toContain("src/http/env-files.ts");
  expect(callers).toContain("src/http/peers.ts");
});

// B-12: existsSync follows a link, so a link to a missing file read as "no
// rules" and every deny stopped applying.
test("a permissions.json link whose target is gone fails closed, not as no rules", () => {
  symlinkSync(join(home, "gone.json"), file);
  expect(() => loadRules(file)).toThrow("link to a file that is not there");
  expect(() => loadPeerMode(file, "/w1")).toThrow("link to a file that is not there");
  expect(() => writePermissions(file, (owner) => owner)).toThrow("link to a file that is not there");
});
