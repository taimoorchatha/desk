// A chat pinned to a provider: the builder passes it on and reads effort-message
// support from that provider's list (docs/spec/providers.md, decision 4).
import { expect, test } from "bun:test";
import { providerOf, takesEffortMessages } from "../../src/llm/providers.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";

function requestFor(created: Record<string, unknown>) {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const append = (type: string, data: unknown) => appendEvent(db, "node-a", clock, { thread: "t1", type, data });
  append("thread.created", { title: "T", effort: "high", system: "Be brief.", ...created });
  append("msg.user", { text: "Hi", clientId: "c1" });
  append("thread.effort_changed", { effort: "low" });
  return buildRequest(threadEvents(db, "t1"), { maxTokens: 1000 });
}

test("the request carries the chat's provider, and an Anthropic chat's carries none", () => {
  const openai = requestFor({ model: "gpt-6-astra", provider: "openai" });
  const claude = requestFor({ model: "claude-opus-5-5" });

  expect(openai.provider).toBe("openai");
  expect("provider" in claude).toBe(false);
});

test("an effort change goes in as a message only where the provider's list says so", () => {
  const astra = requestFor({ model: "gpt-6-astra", provider: "openai" });
  const sol = requestFor({ model: "gpt-6.2-sol", provider: "openai" });

  expect(astra.messages.some((message) => "output_config" in message)).toBe(true);
  expect(astra.effort).toBe("high");
  expect(sol.messages.some((message) => "output_config" in message)).toBe(false);
  expect(sol.effort).toBe("low");
});

test("the lists are per provider", () => {
  expect(takesEffortMessages("anthropic", "claude-opus-5-5")).toBe(true);
  expect(takesEffortMessages("anthropic", "gpt-6-astra")).toBe(false);
  expect(takesEffortMessages("openai", "claude-opus-5-5")).toBe(false);
  expect(takesEffortMessages("openai-2", "gpt-6.3-astra")).toBe(true);
  expect(takesEffortMessages("ollama", "gpt-6-astra")).toBe(false);
  expect(providerOf({})).toBe("anthropic");
  expect(providerOf({ provider: "ollama" })).toBe("ollama");
});
