// The file tools and run_command refuse .env files unless the owner's
// readEnvFiles switch is on for the workspace (ToolCtx.readEnvFiles).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxAvailable, threadTempDir } from "../../src/sandbox/index.ts";
import { editFileTool } from "../../src/tools/edit-file.ts";
import { listFilesTool } from "../../src/tools/list_files.ts";
import { readFileTool } from "../../src/tools/read_file.ts";
import { runTool } from "../../src/tools/registry.ts";
import { runCommandTool } from "../../src/tools/run-command.ts";
import { scanFiles, searchTool } from "../../src/tools/search.ts";
import type { ToolCtx, ToolDef } from "../../src/types.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-envtools-")));
const ws = join(base, "ws");
const home = join(base, "home");
const savedHome = process.env.HOME;
const signal = new AbortController().signal;
const thread = `t-envtools-${process.pid}`;
const SECRETS = [".env", ".ENV.local", "deep/.Env.production"];
const TEMPLATES = [".env.example", ".env.sample", ".env.template"];

beforeAll(() => {
  mkdirSync(home);
  mkdirSync(join(ws, "deep"), { recursive: true });
  for (const path of SECRETS) writeFileSync(join(ws, path), `needle SECRET in ${path}\n`);
  for (const path of TEMPLATES) writeFileSync(join(ws, path), `needle TEMPLATE in ${path}\n`);
  writeFileSync(join(ws, "prod.secrets"), "LINKED\n");
  writeFileSync(join(ws, "plain.txt"), "needle PLAIN\n");
  symlinkSync(".env", join(ws, "notes.txt"));
  symlinkSync("../prod.secrets", join(ws, "deep", ".env"));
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

test("read_file refuses a .env file in any case, through a symlink, or named .env, and says how to allow it", async () => {
  for (const path of [...SECRETS, "notes.txt", "deep/.env"]) {
    const result = await call(readFileTool, { path });
    expect(result.status).toBe("error");
    expect(result.output).toContain(`${path} is a .env file`);
    expect(result.output).toContain("readEnvFiles in permissions.json");
    expect(result.output).toContain("Settings");
  }
});

test("the templates stay readable, and the owner's switch makes the rest readable", async () => {
  for (const path of TEMPLATES) expect((await call(readFileTool, { path })).output).toContain("TEMPLATE");
  for (const path of [...SECRETS, "notes.txt"]) expect((await call(readFileTool, { path }, true)).output).toContain("SECRET");
});

test("writing a .env file stays refused with the switch on", async () => {
  const write = await call(editFileTool, { path: ".env", old_text: "needle", new_text: "changed" }, true);
  expect(write.output).toContain(".env is protected");
  expect(readFileSync(join(ws, ".env"), "utf8")).toBe("needle SECRET in .env\n");
});

test("list_files leaves secret .env files out unless the switch is on", async () => {
  const listed = (await call(listFilesTool, { pattern: "**/.*" })).output.split("\n");
  expect(listed.sort()).toEqual([...TEMPLATES].sort());
  const owner = (await call(listFilesTool, { pattern: "**/.*" }, true)).output.split("\n");
  expect(owner.sort()).toEqual([...SECRETS, ...TEMPLATES].sort());
});

test("search refuses a glob aimed at .env files, and its scan skips them", async () => {
  for (const glob of [".env*", "**/.ENV.local", ".env"]) {
    const result = await call(searchTool, { pattern: "needle", glob });
    expect(result.status).toBe("error");
    expect(result.output).toContain("matches .env files");
  }
  const scanned = (await scanFiles({ pattern: "needle" }, ws, signal)).map((match) => match.text).join("\n");
  expect(scanned).not.toContain("SECRET");
  expect(scanned).toContain("TEMPLATE");
  expect((await scanFiles({ pattern: "needle" }, ws, signal, true)).map((match) => match.text).join("\n")).toContain("SECRET");
});

test("search runs ordinary and excluding globs, keeping .env files out", async () => {
  for (const glob of ["*", "**", "**/*", "*.*", "!node_modules/**", "!.env"]) {
    const result = await call(searchTool, { pattern: "needle", glob });
    expect(result.output).toContain("needle PLAIN");
    expect(result.output).not.toContain("SECRET");
  }
});

describe.skipIf(skipWithoutSandbox(sandboxAvailable() !== undefined))("sandboxed tools", () => {
  test("a search over every file finds no secret, unless the switch is on", async () => {
    expect((await call(searchTool, { pattern: "needle", glob: "**" })).output).not.toContain("SECRET");
    expect((await call(searchTool, { pattern: "needle", glob: "**" }, true)).output).toContain("SECRET");
  });

  test("run_command can't cat a .env file unless the switch is on", async () => {
    const command = "cat .env .ENV.local deep/.Env.production notes.txt deep/.env; cat .env.example";
    const hidden = await call(runCommandTool, { command });
    expect(hidden.output).not.toContain("SECRET");
    expect(hidden.output).not.toContain("LINKED");
    expect(hidden.output).toContain("TEMPLATE");
    expect((await call(runCommandTool, { command }, true)).output).toContain("SECRET in .ENV.local");
  });

  // Seatbelt denies the bytes, so Bun exits 1 with no output; bwrap gives it /dev/null.
  test.skipIf(process.platform !== "darwin")("a command that fails on the hidden .env says why and what to do", async () => {
    writeFileSync(join(ws, "a.js"), 'console.log("ran a.js")\n');
    const failed = await call(runCommandTool, { command: "bun a.js" });
    expect(failed.output).toContain("Exit code 1.");
    expect(failed.output).toContain("--no-env-file");
    expect(failed.output).toContain("Settings");
    const worked = await call(runCommandTool, { command: "bun --no-env-file a.js" });
    expect(worked.output).toContain("ran a.js");
    expect(worked.output).not.toContain("--no-env-file");
  });
});
