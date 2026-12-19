import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinNotes } from "../../src/awareness/notes.ts";
import { deskHelpTool } from "../../src/awareness/tool.ts";
import { config } from "../../src/config.ts";
import { runTool } from "../../src/tools/registry.ts";
import type { ToolCtx } from "../../src/types.ts";

const ctx: ToolCtx = { workspace: "/nowhere", thread: "t1", signal: new AbortController().signal, seen: new Map() };
const help = (input: unknown) => runTool([deskHelpTool], { name: "desk_help", input }, ctx);

// desk_help reads settings.json from desk's home per call, so each test gets a temp one.
const savedHome = config.home;
beforeAll(() => {
  config.home = realpathSync(mkdtempSync(join(tmpdir(), "desk-help-home-")));
});
afterEach(() => rmSync(join(config.home, "settings.json"), { force: true }));
afterAll(() => {
  config.home = savedHome;
});

test("with no topic it lists every registered feature and its topic", async () => {
  const result = await help({});
  expect(result.status).toBe("completed");
  for (const note of builtinNotes) {
    expect(result.output).toContain(note.topic);
    expect(result.output).toContain(`- ${note.line}`);
  }
  expect((await help({ topic: "  " })).output).toBe(result.output);
});

test("a topic returns that feature's line and how-to, whatever its case", async () => {
  const branches = builtinNotes.find((note) => note.topic === "branches")!;
  const result = await help({ topic: " Branches " });
  expect(result).toEqual({ status: "completed", output: `${branches.line}\n\n${branches.help}` });
  expect(result.output).toContain("Branch from here");
});

test("an unknown topic is an error that names the topics desk has", async () => {
  const result = await help({ topic: "teleport" });
  expect(result.status).toBe("error");
  expect(result.output).toStartWith('desk has no help on "teleport". The topics: chats, branches,');
});

test("a package the owner turned off since has no help, and is not listed", async () => {
  writeFileSync(join(config.home, "settings.json"), JSON.stringify({ disabledPackages: ["tangents"] }));
  const listing = (await help({})).output;
  expect(listing).not.toContain("side questions");
  expect(listing).not.toContain("/btw");
  expect(listing).toContain("branches");
  const asked = await help({ topic: "side questions" });
  expect(asked.status).toBe("error");
  expect(asked.output).toStartWith('desk has no help on "side questions".');
});

// Until the owner adds its allow row (N-AWARE-1) each call shows a card, so
// the description asks for it only when the owner wants to know.
test("it is a read: parallel, and its description names no topic and asks for it only on the owner's question", () => {
  expect(deskHelpTool.kind).toBe("read");
  expect(deskHelpTool.parallel).toBe(true);
  expect(deskHelpTool.description).not.toContain("side questions");
  expect(deskHelpTool.description).not.toContain("before telling");
  expect(deskHelpTool.description).toContain("when the owner asks");
});
