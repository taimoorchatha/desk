// The file tools, search, downloads' check, the browser's file pages and the
// prompt files hide keys and credentials files as they hide .env files
// (docs/security/audit.md B-16), unless the owner's readEnvFiles switch is on
// for the workspace.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileRefusal } from "../../src/browser/host.ts";
import { sandboxAvailable, threadTempDir } from "../../src/sandbox/index.ts";
import { listFilesTool } from "../../src/tools/list_files.ts";
import { insideWorkspace, OutsideWorkspaceError } from "../../src/tools/paths.ts";
import { readFileTool } from "../../src/tools/read_file.ts";
import { runTool } from "../../src/tools/registry.ts";
import { scanFiles, searchTool } from "../../src/tools/search.ts";
import type { ToolCtx, ToolDef } from "../../src/types.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-secrettools-")));
const ws = join(base, "ws");
const home = join(base, "home");
const savedHome = process.env.HOME;
const signal = new AbortController().signal;
const thread = `t-secrettools-${process.pid}`;
const SECRETS = ["id_rsa", "deep/server.pem", "deep/tls.KEY", ".npmrc", ".aws/credentials", ".ssh/config", "deep/.ssh/known_hosts", ".docker/config.json"];
const READABLE = ["id_rsa.pub", "certifi/cacert.pem", "plain.txt"];

beforeAll(() => {
  mkdirSync(home);
  for (const path of SECRETS) {
    mkdirSync(join(ws, dirname(path)), { recursive: true });
    writeFileSync(join(ws, path), `needle SECRET in ${path}\n`);
  }
  for (const path of READABLE) {
    mkdirSync(join(ws, dirname(path)), { recursive: true });
    writeFileSync(join(ws, path), `needle OPEN in ${path}\n`);
  }
  symlinkSync("id_rsa", join(ws, "key-link.txt"));
  process.env.HOME = home;
});

afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
  rmSync(threadTempDir(thread), { recursive: true, force: true });
});

function call(def: ToolDef, input: unknown, readEnvFiles?: boolean) {
  const ctx: ToolCtx = { workspace: ws, thread, signal, seen: new Map(), readEnvFiles };
  return runTool([def], { name: def.name, input }, ctx);
}

test("read_file refuses a key or credentials file, or a link to one, and says how to allow it", async () => {
  for (const path of [...SECRETS, "key-link.txt"]) {
    const result = await call(readFileTool, { path });
    expect([path, result.status]).toEqual([path, "error"]);
    expect(result.output).toContain(`${path} is a key or credentials file`);
    expect(result.output).toContain("readEnvFiles in permissions.json");
  }
});

test("public keys and CA bundles stay readable, and the owner's switch makes the rest readable", async () => {
  for (const path of READABLE) expect((await call(readFileTool, { path })).output).toContain("OPEN");
  for (const path of SECRETS) expect((await call(readFileTool, { path }, true)).output).toContain("SECRET");
});

test("list_files leaves them out, and won't list inside .ssh, unless the switch is on", async () => {
  const listed = (await call(listFilesTool, { pattern: "**/*" })).output.split("\n");
  expect(listed.filter((path) => SECRETS.includes(path))).toEqual([]);
  expect(listed).toContain("id_rsa.pub");
  const inside = await call(listFilesTool, { path: ".ssh", pattern: "*" });
  expect(inside.status).toBe("error");
  expect(inside.output).toContain("is a key or credentials file");
  const owner = (await call(listFilesTool, { pattern: "**/*" }, true)).output.split("\n");
  for (const path of SECRETS) expect(owner).toContain(path);
});

test("search refuses a glob aimed at key files, and its scan skips them", async () => {
  for (const glob of ["*.pem", "**/id_rsa", ".npmrc"]) {
    const result = await call(searchTool, { pattern: "needle", glob });
    expect([glob, result.status]).toEqual([glob, "error"]);
    expect(result.output).toContain("matches key or credentials files");
  }
  const scanned = (await scanFiles({ pattern: "needle" }, ws, signal)).map((match) => match.text).join("\n");
  expect(scanned).not.toContain("SECRET");
  expect(scanned).toContain("OPEN in plain.txt");
  expect((await scanFiles({ pattern: "needle" }, ws, signal, true)).map((match) => match.text).join("\n")).toContain("SECRET");
});

test("a download, which goes through insideWorkspace, is refused the same way", () => {
  expect(() => insideWorkspace(ws, ".aws/credentials", "read")).toThrow(OutsideWorkspaceError);
  expect(insideWorkspace(ws, ".aws/credentials", "read", true)).toBe(join(ws, ".aws/credentials"));
});

test("the browser's file pages and uploads refuse them", () => {
  const refuse = fileRefusal(ws, false);
  expect(refuse(join(ws, "deep/server.pem"))).toContain("is a key or credentials file");
  expect(refuse(join(ws, "key-link.txt"))).toContain("is a key or credentials file");
  expect(refuse(join(ws, "id_rsa.pub"))).toBeUndefined();
  expect(fileRefusal(ws, true)(join(ws, "deep/server.pem"))).toBeUndefined();
});

describe.skipIf(skipWithoutSandbox(sandboxAvailable() !== undefined))("sandboxed search", () => {
  test("a search over every file finds no secret, unless the switch is on", async () => {
    const hidden = (await call(searchTool, { pattern: "needle", glob: "**" })).output;
    expect(hidden).not.toContain("SECRET");
    expect(hidden).toContain("OPEN in plain.txt");
    expect((await call(searchTool, { pattern: "needle", glob: "**" }, true)).output).toContain("SECRET");
  });
});
