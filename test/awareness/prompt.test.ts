import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { builtinNotes, type FeatureNote } from "../../src/awareness/notes.ts";
import { awarenessBlock, chatSystem, modelFacts, switchNote } from "../../src/awareness/prompt.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";

const notes: FeatureNote[] = [
  { package: "one", topic: "one", line: "One: the first feature.", help: "" },
  { package: "two", topic: "two", line: "Two: the second feature.", help: "" },
];
const opus = { label: "Claude Opus 5.5 (claude-opus-5-5)", provider: "Anthropic", price: "$4 in and $20 out per million tokens (estimated)" };
const facts = { ...opus, workspace: "/Users/someone/desk-workspace/a-long-project-name" };
const endpoints = {
  endpoints: [
    { id: "openrouter", name: "OpenRouter", kind: "openrouter" as const, baseUrl: "https://openrouter.ai/api/v1" },
    { id: "ollama", name: "My Ollama", kind: "ollama" as const, baseUrl: "http://127.0.0.1:11434/v1" },
    { id: "openai", name: "Local proxy", kind: "openai" as const, baseUrl: "http://127.0.0.1:4000/v1" },
    { id: "vllm", name: "Tunnelled vLLM", kind: "vllm" as const, baseUrl: "http://127.0.0.1:8000/v1" },
  ],
};

test("the model and provider read as the picker shows them, with the price desk knows", () => {
  const listed = [{ id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1, efforts: [] }];
  expect(modelFacts("anthropic", "claude-opus-5-5", listed, {})).toEqual(opus);
  expect(modelFacts("anthropic", "claude-opus-5-5", undefined, {}).label).toBe("claude-opus-5-5");
  expect(modelFacts("openrouter", "z-ai/glm-5:free", undefined, endpoints)).toEqual({ label: "z-ai/glm-5:free", provider: "OpenRouter", price: "free (an OpenRouter free model)" });
  expect(modelFacts("openrouter", "z-ai/glm-5", undefined, endpoints).price).toBe("price unknown");
  expect(modelFacts("ollama", "qwen3", undefined, endpoints)).toEqual({ label: "qwen3", provider: "My Ollama", price: "free (it runs on this machine)" });
  expect(modelFacts("groq-2", "llama", undefined, {}).provider).toBe("Groq");
});

// A proxy or an ssh tunnel on 127.0.0.1 may front a paid or remote model.
test("a loopback address says free only for a local-model server, and never over a known price", () => {
  expect(modelFacts("openai", "gpt-6.2-sol", undefined, endpoints).price).toBe("$2 in and $10 out per million tokens (estimated)");
  expect(modelFacts("vllm", "qwen3", undefined, endpoints).price).toBe("no per-token price known; the server is at a local address");
});

test("the block's exact text for fixed facts and a fixed note list", () => {
  expect(awarenessBlock(facts, notes, true)).toBe(
    [
      "You are a chat in desk, the owner's self-hosted AI workspace. The owner talks to you in a browser; you act through tools.",
      "You run on Claude Opus 5.5 (claude-opus-5-5) from Anthropic. Price: $4 in and $20 out per million tokens (estimated).",
      "This chat started in the folder /Users/someone/desk-workspace/a-long-project-name.",
      "",
      "What desk can do (desk_help with a topic says how):",
      "- One: the first feature.",
      "- Two: the second feature.",
      "Most are the owner's controls, not your tools: when one would help, say where it is.",
    ].join("\n"),
  );
  expect(awarenessBlock(facts, notes, false)).toContain("\nWhat desk can do:\n");
  expect(awarenessBlock(facts, [], true)).not.toContain("What desk can do");
});

// Raised from 1,400 for project instructions' line (docs/spec/memory.md, 11),
// then from 1,450 for child chats' (docs/spec/child-chats.md, 12), then from
// 1,600 for automatic compaction's (docs/spec/compaction.md, 12), then from
// 1,610 for observational memory's (docs/spec/observational-memory.md, 12),
// then from 1,730 for memory's (docs/spec/memory.md, 11), all shortened from
// the specs' wording to fit.
test("every shipped note fits in about 400 tokens, each line led by its topic", () => {
  expect(chatSystem(facts, {}, "", true).length).toBeLessThanOrEqual(1800);
  for (const note of builtinNotes) expect(note.line.toLowerCase()).toStartWith(`${note.topic}: `);
});

test("the owner's own prompt follows the block whole, and an empty one adds nothing", () => {
  const block = chatSystem(facts, {}, "", true);
  expect(chatSystem(facts, {}, "Be kind.\n\nVery.", true)).toBe(`${block}\n\nBe kind.\n\nVery.`);
  expect(block).toContain("- Branches: ");
  const turnedOff = chatSystem(facts, { disabledPackages: ["branches"], disabledTools: ["desk_help"] }, "", true);
  expect(turnedOff).not.toContain("Branches");
  expect(turnedOff).not.toContain("desk_help");
});

test("with awareness off in settings.json, a chat gets only the owner's prompt", () => {
  expect(chatSystem(facts, { awareness: false }, "Only this.", true)).toBe("Only this.");
  expect(chatSystem(facts, { awareness: false }, "", true)).toBe("");
  expect(chatSystem(facts, { awareness: true }, "Only this.", true)).toStartWith("You are a chat in desk");
});

test("a model switch's note names the new model, provider and price", () => {
  expect(switchNote(opus)).toBe("The owner switched this chat's model. From here on: You run on Claude Opus 5.5 (claude-opus-5-5) from Anthropic. Price: $4 in and $20 out per million tokens (estimated).");
});

// Invariant 3 for the new prompt: fixed bytes, and the next request extends them.
test("a chat made with the block builds fixed request bytes, and the next request keeps them as its prefix", () => {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock(() => 1_800_000_000_000);
  const append = (type: string, data: unknown, parent?: string) => appendEvent(db, "node-a", clock, { thread: "t1", type, data, parent });
  const system = awarenessBlock(facts, notes, true);
  append("thread.created", { title: "T", model: "claude-opus-5-5", effort: "high", system, workspace: facts.workspace, tools: [] });
  const first = append("msg.user", { text: "hi", clientId: "c1" });
  const before = JSON.stringify(buildRequest(threadEvents(db, "t1"), { maxTokens: 64000 }));
  expect(createHash("sha256").update(before).digest("hex")).toBe("de95f8f8c8909636f2a504f5cf6fe560a6aedeba66c21fb3dafbbf62e3be8081");

  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  append("execution.started", { executionId: "e1" });
  append("msg.assistant", { executionId: "e1", model: "claude-opus-5-5", content: [{ type: "text", text: "Hello.", citations: null }], stopReason: "end_turn", usage }, first.id);
  append("execution.ended", { executionId: "e1", outcome: "done" });
  append("msg.user", { text: "again", clientId: "c2" });
  const after = buildRequest(threadEvents(db, "t1"), { maxTokens: 64000 });
  const earlier = JSON.parse(before);
  expect(after.system).toBe(earlier.system);
  expect(after.messages.slice(0, earlier.messages.length)).toEqual(earlier.messages);
});
