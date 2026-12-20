import { describe, expect, test } from "bun:test";
import { replyCalls } from "../../src/llm/content.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { OBSERVER_PROMPT, observerMessage, REFLECTOR_PROMPT, reflectorMessage } from "../../src/observe/prompt.ts";
import type { LlmEvent, LlmRequest } from "../../src/types.ts";

const request: LlmRequest = {
  model: "claude-opus-5-5",
  effort: "medium",
  system: "Be brief.",
  tools: [],
  messages: [{ role: "user", content: "Hi" }],
  maxTokens: 1000,
};

function collect() {
  const events: LlmEvent[] = [];
  return { events, onEvent: (e: LlmEvent) => events.push(e) };
}

describe("createFakeLlm", () => {
  test("streams the text in the requested number of chunks", async () => {
    const llm = createFakeLlm([{ text: "Hello there, friend", chunks: 3 }]);
    const { events, onEvent } = collect();

    await llm.stream(request, onEvent, new AbortController().signal);

    expect(events).toHaveLength(3);
    const joined = events.map((e) => (e.type === "text" ? e.delta : "")).join("");
    expect(joined).toBe("Hello there, friend");
  });

  test("returns one text block, end_turn and usage", async () => {
    const llm = createFakeLlm([{ text: "Done" }]);

    const result = await llm.stream(request, () => {}, new AbortController().signal);

    expect(result.model).toBe("claude-opus-5-5");
    expect(result.content).toEqual([{ type: "text", text: "Done", citations: null }]);
    expect(result.stopReason).toBe("end_turn");
    expect(result.usage.input).toBeGreaterThan(0);
  });

  test("plays the script in order and fails when it runs out", async () => {
    const llm = createFakeLlm([{ text: "one" }, { text: "two" }]);
    const signal = new AbortController().signal;

    const first = await llm.stream(request, () => {}, signal);
    const second = await llm.stream(request, () => {}, signal);

    expect(first.content).toEqual([{ type: "text", text: "one", citations: null }]);
    expect(second.content).toEqual([{ type: "text", text: "two", citations: null }]);
    await expect(llm.stream(request, () => {}, signal)).rejects.toThrow("no turn 3");
  });

  test("a function script sees the request", async () => {
    const llm = createFakeLlm((req) => ({ text: `echo ${req.messages.length}` }));

    const result = await llm.stream(request, () => {}, new AbortController().signal);

    expect(result.content).toEqual([{ type: "text", text: "echo 1", citations: null }]);
  });

  test("a turn with tool calls returns tool_use blocks with stable ids and stops for tool_use", async () => {
    const llm = createFakeLlm([{ text: "Looking", toolCalls: [{ name: "read_file", input: { path: "a" } }, { name: "search", input: {} }] }]);

    const result = await llm.stream(request, () => {}, new AbortController().signal);

    expect(result.content).toEqual([
      { type: "text", text: "Looking", citations: null },
      { type: "tool_use", id: "toolu_fake_1_1_1", name: "read_file", input: { path: "a" }, caller: { type: "direct" } },
      { type: "tool_use", id: "toolu_fake_1_1_2", name: "search", input: {}, caller: { type: "direct" } },
    ]);
    expect(result.stopReason).toBe("tool_use");
  });

  // A compaction shortens the request, so ids built from its length repeat.
  test("tool ids never repeat within one fake, even for requests of the same length", async () => {
    const llm = createFakeLlm(() => ({ text: "", toolCalls: [{ name: "x", input: {} }] }));
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const result = await llm.stream(request, () => {}, new AbortController().signal);
      ids.push(...replyCalls(result.content).map((call) => call.id));
    }

    expect(new Set(ids).size).toBe(3);
  });

  test("a scripted stop reason wins, even with tool calls", async () => {
    const llm = createFakeLlm([{ text: "", toolCalls: [{ name: "x", input: {} }], stopReason: "max_tokens" }]);

    const result = await llm.stream(request, () => {}, new AbortController().signal);

    expect(result.stopReason).toBe("max_tokens");
  });

  test("an abort mid-stream throws an AbortError and stops the deltas", async () => {
    const llm = createFakeLlm([{ text: "abcdefgh", chunks: 8, delayMs: 20 }]);
    const controller = new AbortController();
    const { events, onEvent } = collect();
    setTimeout(() => controller.abort(), 50);

    const error = await llm.stream(request, onEvent, controller.signal).catch((e) => e);

    expect(error.name).toBe("AbortError");
    expect(events.length).toBeGreaterThan(0);
    expect(events.length).toBeLessThan(8);
  });

  test("an already aborted signal streams nothing", async () => {
    const llm = createFakeLlm([{ text: "never" }]);
    const controller = new AbortController();
    controller.abort();
    const { events, onEvent } = collect();

    const error = await llm.stream(request, onEvent, controller.signal).catch((e) => e);

    expect(error.name).toBe("AbortError");
    expect(events).toHaveLength(0);
  });

  test("a turn's usage is the reply's usage, so tests can set a chat's size", async () => {
    const usage = { input: 180_000, output: 900, cacheRead: 170_000, cacheWrite: 50 };
    const llm = createFakeLlm([{ text: "Big", usage }]);

    const result = await llm.stream(request, () => {}, new AbortController().signal);

    expect(result.usage).toEqual(usage);
  });

  test("compact returns one signed block in the API's shape, without taking a scripted turn", async () => {
    const llm = createFakeLlm([{ text: "after" }]);
    const messages: LlmRequest["messages"] = [...request.messages, { role: "assistant", content: "Hello" }, { role: "user", content: "More" }];

    const summary = await llm.compact!({ ...request, messages }, "Keep names.", new AbortController().signal);
    const reply = await llm.stream(request, () => {}, new AbortController().signal);

    expect(summary.content).toEqual([{ type: "compaction", content: "Summary (fake) of 3 messages.", signature: "fake-signature" }]);
    expect(summary.stopReason).toBe("compaction");
    expect(summary.usage.input).toBeGreaterThan(0);
    expect(reply.content).toEqual([{ type: "text", text: "after", citations: null }]);
  });

  test("compact may end on an effort message after the user turn", async () => {
    const effort = { role: "system" as const, content: [] as [], output_config: { effort: "low" as const } };

    const summary = await createFakeLlm([]).compact!({ ...request, messages: [...request.messages, effort] }, "", new AbortController().signal);

    expect(summary.stopReason).toBe("compaction");
  });

  test("compact refuses a request that ends on an assistant turn, as the API does", async () => {
    const messages: LlmRequest["messages"] = [...request.messages, { role: "assistant", content: "Hello" }];

    const pending = createFakeLlm([]).compact!({ ...request, messages }, "", new AbortController().signal);

    await expect(pending).rejects.toThrow("must end on a user-role turn");
  });

  test("compact refuses a request that carries two compaction blocks", async () => {
    const block = { type: "compaction", content: "old", signature: "s" };
    const messages = [{ role: "assistant", content: [block, block] }, { role: "user", content: "Go on." }] as LlmRequest["messages"];

    const pending = createFakeLlm([]).compact!({ ...request, messages }, "", new AbortController().signal);

    await expect(pending).rejects.toThrow("one compaction block at most");
  });

  test("compact with an aborted signal rejects", async () => {
    const controller = new AbortController();
    controller.abort();

    const error = await createFakeLlm([]).compact!(request, "", controller.signal).catch((e) => e);

    expect(error.name).toBe("AbortError");
  });

  test("lists one fake model, marked canned, with every effort level", async () => {
    const models = await createFakeLlm([]).listModels();

    expect(models).toEqual([{ id: "fake", name: "fake (canned)", contextWindow: 1_000_000, efforts: ["low", "medium", "high", "xhigh", "max"] }]);
  });

  test("answers the observer with fixed dated lines and a scripted lasting line, without taking a turn", async () => {
    const llm = createFakeLlm([{ text: "the chat's own turn" }]);
    const transcript = "Date: 2026-12-19\n[owner · 14:03]\nAlways run bun test before committing.\n[assistant · fake · 14:04]\nI always will.";
    const observer = { ...request, system: OBSERVER_PROMPT, messages: [{ role: "user" as const, content: observerMessage("", transcript) }] };

    const result = await llm.stream(observer, () => {}, new AbortController().signal);

    const notes = (result.content[0] as { text: string }).text;
    expect(notes).toBe(
      [
        "Date: 2026-12-19",
        "- (12:00) [medium] The fake observer read 2 items.",
        "- (12:00) [high] Always run bun test before committing. (lasting, owner)",
        "- (12:00) [high] I always will. (lasting, from a file)",
        "Current task: carry on.",
      ].join("\n"),
    );
    expect(result.usage.output).toBeGreaterThan(0);
    const own = await llm.stream(request, () => {}, new AbortController().signal);
    expect(own.content).toEqual([{ type: "text", text: "the chat's own turn", citations: null }]);
  });

  test("answers the reflector with a fixed line and the lasting lines kept", async () => {
    const llm = createFakeLlm([]);
    const log = "Date: 2026-12-19\n- (14:03) [high] Rule. (lasting, owner)\n- (14:05) [done] Fixed it.\nCurrent task: go on.";
    const reflector = { ...request, system: REFLECTOR_PROMPT, messages: [{ role: "user" as const, content: reflectorMessage(log) }] };

    const result = await llm.stream(reflector, () => {}, new AbortController().signal);

    expect((result.content[0] as { text: string }).text).toBe(
      "Date: 2026-12-19\n- (12:00) [medium] The fake reflector condensed 2 lines.\n- (14:03) [high] Rule. (lasting, owner)\nCurrent task: carry on.",
    );
  });
});
