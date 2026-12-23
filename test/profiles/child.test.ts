// What a profile makes of a new chat's tools, model and effort: never more than its parent.
import { expect, test } from "bun:test";
import { profileEffort, profileModel, profileSection, shapeTools } from "../../src/profiles/child.ts";
import type { Profile } from "../../src/profiles/find.ts";
import { builtinTools, toApiTools } from "../../src/tools/registry.ts";
import type { ModelInfo } from "../../src/types.ts";

const parentTools = toApiTools(builtinTools);
const profile = (extra: Partial<Profile>): Profile => ({ name: "p", description: "d", source: "home", path: "/h/p.md", hash: "h", prompt: "Be p.", ignored: [], ...extra });
const names = (shaped: { tools: { name: string }[] }) => shaped.tools.map((tool) => tool.name);

test("each Claude Code tool name maps to desk's, in the parent's order", () => {
  const tools = ["Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "Bash", "Agent"];
  const shaped = shapeTools(profile({ tools }), parentTools);
  const expected = ["read_file", "list_files", "search", "write_file", "edit_file", "run_command", "start_chat", "read_chat"];
  expect(names(shaped)).toEqual(names({ tools: parentTools }).filter((name) => expected.includes(name)));
  expect(names(shaped)).toHaveLength(expected.length);
  expect(shaped.notes).toEqual([]);
  expect(names(shapeTools(profile({ tools: ["Task"] }), parentTools))).toEqual(["read_chat", "start_chat"]);
  // desk's own names work too.
  expect(names(shapeTools(profile({ tools: ["recall", "read_file"] }), parentTools))).toEqual(["read_file", "recall"]);
});

test("no tools field means the parent's; a pattern, an unknown name and one the parent lacks are left out with a note", () => {
  expect(names(shapeTools(profile({}), parentTools))).toEqual(parentTools.map((tool) => tool.name));
  const readOnly = parentTools.filter((tool) => tool.name === "read_file");
  const shaped = shapeTools(profile({ tools: ["Read", "Bash(git *)", "WebFetch", "Grep"] }), readOnly);
  expect(names(shaped)).toEqual(["read_file"]);
  expect(shaped.notes).toEqual([
    "left out Bash(git *): desk can't limit a tool to some of its calls",
    "left out WebFetch: desk has no such tool",
    "left out search: the chat that started this one doesn't have it",
  ]);
});

test("disallowedTools come off after mapping; plan keeps only tools that change nothing; other modes never widen", () => {
  const less = shapeTools(profile({ disallowedTools: ["Bash", "Write", "Edit"] }), parentTools);
  expect(names(less)).not.toContain("run_command");
  expect(names(less)).not.toContain("write_file");
  expect(names(less)).not.toContain("edit_file");
  expect(names(less)).toContain("read_file");
  const plan = shapeTools(profile({ tools: ["Read", "Edit", "Bash", "Grep"], permissionMode: "plan" }), parentTools);
  expect(names(plan)).toEqual(["read_file", "search"]);
  const bypass = shapeTools(profile({ tools: ["Read"], permissionMode: "bypassPermissions" }), parentTools);
  expect(names(bypass)).toEqual(["read_file"]);
  expect(bypass.notes).toEqual(["ignored permissionMode bypassPermissions: only plan applies in desk; the owner's rules decide what asks"]);
});

// A deny that desk can't read exactly must still deny, never pass silently.
test("a disallowed pattern takes away the whole tool, and a disallowed name desk doesn't know is noted", () => {
  const shaped = shapeTools(profile({ disallowedTools: ["Bash(rm *)", "WebFetch", "Edit"] }), parentTools);
  expect(names(shaped)).not.toContain("run_command");
  expect(names(shaped)).not.toContain("edit_file");
  expect(names(shaped)).toContain("write_file");
  expect(shaped.notes).toEqual([
    "took away all of Bash for Bash(rm *): desk can't take away only some of a tool's calls",
    "couldn't take away WebFetch: desk has no such tool",
  ]);
});

test("a model alias is the family's first listed model on the provider; anything else keeps the parent's, with a note", () => {
  const listed: ModelInfo[] = [
    { id: "gpt-haiku", name: "x", provider: "openai", contextWindow: 1, efforts: [] },
    { id: "claude-haiku-5-5", name: "Haiku 5.5", contextWindow: 1, efforts: [] },
    { id: "claude-haiku-4-5", name: "Haiku 4.5", contextWindow: 1, efforts: [] },
    { id: "claude-opus-5-5", name: "Opus 5.5", contextWindow: 1, efforts: [] },
  ];
  expect(profileModel(profile({ model: "haiku" }), listed, "anthropic", "m")).toEqual({ model: "claude-haiku-5-5" });
  expect(profileModel(profile({ model: "claude-opus-5-5" }), listed, "anthropic", "m")).toEqual({ model: "claude-opus-5-5" });
  expect(profileModel(profile({ model: "inherit" }), listed, "anthropic", "m")).toEqual({ model: "m" });
  expect(profileModel(profile({}), undefined, "anthropic", "m")).toEqual({ model: "m" });
  expect(profileModel(profile({ model: "sonnet" }), listed, "anthropic", "m")).toEqual({ model: "m", note: "kept this chat's model, not sonnet: anthropic doesn't list it" });
  expect(profileModel(profile({ model: "haiku" }), undefined, "anthropic", "m")).toEqual({ model: "m", note: "kept this chat's model, not haiku: the model list didn't answer" });
});

test("an effort is used only if desk knows it; the prompt follows desk's under its own heading", () => {
  expect(profileEffort(profile({ effort: "low" }))).toEqual({ effort: "low" });
  expect(profileEffort(profile({ effort: "ultra" }))).toEqual({ note: "ignored effort ultra: it isn't one of low, medium, high, xhigh, max" });
  expect(profileEffort(profile({}))).toEqual({});
  expect(profileSection(profile({}))).toBe('\n\n# Agent profile: p\n\nThe chat that started you named the agent profile "p" (/h/p.md). It sets your role:\n\nBe p.');
  expect(profileSection(profile({ prompt: "" }))).toBe("");
});
