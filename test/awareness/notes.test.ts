import { expect, test } from "bun:test";
import { activeNotes, builtinNotes, type FeatureNote } from "../../src/awareness/notes.ts";
import { builtinTools } from "../../src/tools/registry.ts";
import { longChatsNote } from "../../src/web/packages/compaction/about.ts";
import { builtinPackages } from "../../src/web/packages/index.ts";

const plain: FeatureNote = { package: "plain", topic: "plain", line: "Plain.", help: "Plain help." };
const tooled: FeatureNote = { package: "tooled", tools: ["a", "b"], topic: "tooled", line: "Tooled.", help: "Tooled help." };

test("every note belongs to a shipped UI package and names only real tools", () => {
  const packageIds = builtinPackages.map((pkg) => pkg.id);
  const toolNames = builtinTools.map((tool) => tool.name);
  for (const note of builtinNotes) {
    expect(packageIds).toContain(note.package);
    for (const tool of note.tools ?? []) expect(toolNames).toContain(tool);
  }
});

test("each topic is named once, and the owner's features are all there", () => {
  const topics = builtinNotes.map((note) => note.topic);
  expect(new Set(topics).size).toBe(topics.length);
  const wanted = ["branches", "side questions", "other chats", "rewind", "approvals", "yolo", "activity", "settings"];
  for (const topic of wanted) expect(topics).toContain(topic);
});

test("a package the owner turned off leaves its note out", () => {
  expect(activeNotes({}, [plain, tooled], true)).toEqual([plain, tooled]);
  expect(activeNotes({ disabledPackages: ["plain"] }, [plain, tooled], true)).toEqual([tooled]);
});

// The UI keeps these packages on whatever settings.json says, so a chat must hear of them.
test("a guard-rail package's id in disabledPackages leaves its note in, as the UI does", () => {
  const yolo = builtinNotes.find((note) => note.package === "yolo")!;
  expect(activeNotes({ disabledPackages: ["yolo"] }, [yolo], true)).toEqual([yolo]);
});

test("the YOLO note is there only while the owner can turn YOLO on", () => {
  const yolo = builtinNotes.find((note) => note.package === "yolo")!;
  expect(activeNotes({}, [plain, yolo], false)).toEqual([plain]);
  expect(yolo.line).not.toContain("risk-checked");
});

// A note that stays while one of its tools is on can't name them all in its line.
test("a note goes once every tool it needs is off, and stays while one is on without naming its tools", () => {
  expect(activeNotes({ disabledTools: ["a"] }, [plain, tooled], true)).toEqual([plain, tooled]);
  expect(activeNotes({ disabledTools: ["a", "b"] }, [plain, tooled], true)).toEqual([plain]);
  const manyTooled = builtinNotes.filter((note) => (note.tools?.length ?? 0) > 1);
  expect(manyTooled.length).toBeGreaterThan(0);
  for (const note of manyTooled) {
    for (const tool of note.tools!) expect(note.line).not.toContain(tool);
  }
});

// Automatic compaction is on by default and spends money, so the model must
// be able to tell the owner it happens and how to change it.
test("the long chats note says desk compacts on its own, and how the owner changes that", () => {
  expect(longChatsNote.line).toContain("desk compacts near the window");
  for (const setting of ["settings.json", "auto", "pauseAfterUndo", "windows"]) expect(longChatsNote.help).toContain(setting);
});
