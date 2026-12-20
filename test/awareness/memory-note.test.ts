// desk_help explains memory, and the note leaves new chats when memory is off (docs/spec/memory.md, G511).
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeNotes, builtinNotes } from "../../src/awareness/notes.ts";
import { deskHelpTool } from "../../src/awareness/tool.ts";
import { config } from "../../src/config.ts";
import { builtinSections, composeSystem } from "../../src/prompt/sections.ts";
import { runTool } from "../../src/tools/registry.ts";
import type { ToolCtx } from "../../src/types.ts";
import { memoryNote } from "../../src/web/packages/memory/about.ts";

const ctx: ToolCtx = { workspace: "/nowhere", thread: "t1", signal: new AbortController().signal, seen: new Map() };
const help = (input: unknown) => runTool([deskHelpTool], { name: "desk_help", input }, ctx);

const savedHome = config.home;
beforeAll(() => {
  config.home = realpathSync(mkdtempSync(join(tmpdir(), "desk-memory-help-")));
});
afterEach(() => rmSync(join(config.home, "settings.json"), { force: true }));
afterAll(() => {
  config.home = savedHome;
});

test("the memory note is registered, and desk_help explains scopes, review, the cap, secrets and Settings", async () => {
  expect(builtinNotes).toContain(memoryNote);
  const result = await help({ topic: "memory" });
  expect(result.status).toBe("completed");
  for (const word of ["500 characters", "reviewed", "unreviewed", "secret", "Settings → Memory", "recall", "remember", "forget"]) expect(result.output).toContain(word);
});

// The note must describe what is built: the card's buttons, what the secret check catches, and suggested memories (OMI).
test("the note names the card's real buttons, the secret check's real reach, and where suggested memories wait", () => {
  expect(memoryNote.help).toContain("Allow once or Deny");
  expect(memoryNote.help).not.toContain("Don't save");
  expect(memoryNote.help).toContain("not every password");
  expect(memoryNote.help).toContain("Settings → Suggested memories");
});

test("settings.json's memory switch takes the note out of new chats and desk_help's topics", async () => {
  expect(activeNotes({}, [memoryNote], true)).toEqual([memoryNote]);
  expect(activeNotes({ memory: false }, [memoryNote], true)).toEqual([]);
  writeFileSync(join(config.home, "settings.json"), JSON.stringify({ memory: false }));
  const result = await help({ topic: "memory" });
  expect(result.status).toBe("error");
  expect(result.output).toStartWith('desk has no help on "memory".');
  expect((await help({})).output).not.toContain("Memory: notes the owner keeps");
});

test("the package turned off, or every memory tool turned off, leaves the note out", () => {
  expect(activeNotes({ disabledPackages: ["memory"] }, [memoryNote], true)).toEqual([]);
  expect(activeNotes({ disabledTools: ["remember", "forget"] }, [memoryNote], true)).toEqual([memoryNote]);
  expect(activeNotes({ disabledTools: ["remember", "forget", "recall"] }, [memoryNote], true)).toEqual([]);
});

// memory.md decision 11: with every memory tool off, the note leaves new chats.
test("a chat started with Saved memories unchecked is told nothing about memory", () => {
  const facts = { label: "fake", provider: "Anthropic", price: "price unknown", workspace: "/nowhere" };
  const input = { facts, settings: {}, workspace: "/nowhere", options: {}, ownerSystem: "", isYoloOn: false, dataDir: "/nowhere/.desk" };
  expect(composeSystem(builtinSections, input).system).toContain("- Memory:");
  expect(composeSystem(builtinSections, { ...input, options: { memory: false as const } }).system).not.toContain("- Memory:");
});
