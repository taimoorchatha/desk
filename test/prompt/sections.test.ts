import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatSystem } from "../../src/awareness/prompt.ts";
import { builtinSections, composeSystem, type Section, type SectionInput } from "../../src/prompt/sections.ts";
import type { Settings } from "../../src/settings/file.ts";

const workspace = "/Users/someone/desk-workspace/project";
// An empty home, so the owner's own ~/.claude/skills never reach these prompts.
const fakeHome = mkdtempSync(join(tmpdir(), `desk-sections-home-${process.pid}-`));
const savedHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = fakeHome;
});
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(fakeHome, { recursive: true, force: true });
});
const facts = { label: "fake", provider: "Anthropic", price: "price unknown", workspace };

function input(settings: Settings, ownerSystem: string, isYoloOn = false): SectionInput {
  return { facts, settings, workspace, options: {}, ownerSystem, isYoloOn, dataDir: "/nowhere/.desk" };
}

// AWARE's chatSystem is what every existing chat was made with: the sections
// must give the same bytes, so new chats read exactly as before.
test("the built-in sections give exactly the prompt AWARE's chatSystem gave", () => {
  const cases: [Settings, string, boolean][] = [
    [{}, "Be brief.", false],
    [{}, "", false],
    [{}, "Be brief.", true],
    [{ awareness: false }, "Only this.", false],
    [{ awareness: false }, "", false],
    [{ disabledTools: ["desk_help"], disabledPackages: ["tangents"] }, "Be kind.", false],
  ];
  for (const [settings, ownerSystem, isYoloOn] of cases) {
    const composed = composeSystem(builtinSections, input(settings, ownerSystem, isYoloOn));
    expect(composed.system).toBe(chatSystem(facts, settings, ownerSystem, isYoloOn));
    expect(composed.pinned).toEqual({});
  }
});

test("awareness comes first, then the owner's prompt, the project's instructions, saved memories and skills", () => {
  expect(builtinSections.map((section) => section.id)).toEqual(["awareness", "owner", "instructions", "memory", "skills"]);
  const { system } = composeSystem(builtinSections, input({}, "Be brief."));
  expect(system).toStartWith("You are a chat in desk");
  expect(system).toEndWith("\n\nBe brief.");
});

test("sections join with one blank line, an empty one adds nothing, and each pins its fields", () => {
  const sections: Section[] = [
    { id: "a", compose: () => ({ text: "First." }) },
    { id: "empty", compose: () => ({ text: "", pinned: { instructions: [] } }) },
    { id: "b", compose: ({ options }) => ({ text: "Second.", pinned: options.memory === false ? { memory: { off: true } } : {} }) },
  ];
  const on = composeSystem(sections, input({}, ""));
  expect(on).toEqual({ system: "First.\n\nSecond.", pinned: { instructions: [] } });
  const off = composeSystem(sections, { ...input({}, ""), options: { memory: false } });
  expect(off).toEqual({ system: "First.\n\nSecond.", pinned: { instructions: [], memory: { off: true } } });
});

test("no sections make an empty prompt", () => {
  expect(composeSystem([], input({}, "Be brief."))).toEqual({ system: "", pinned: {} });
});
