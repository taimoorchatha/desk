// An agent's model and thinking-level choices: read from what it reports,
// picked by the owner through the composer, and refused when not offered.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { agentOptionRefusal, agentPicks, readAgentOptions } from "../../src/agents/options.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import type { StoredEvent } from "../../src/types.ts";
import { startDesk } from "../http/server.ts";

const model = { id: "model", name: "Model", category: "model", type: "select", currentValue: "auto", options: [{ value: "auto", name: "Auto" }, { value: "opus" }] };
const read = readAgentOptions([model]);

describe("reading an agent's options", () => {
  test("keeps model and thought_level, names a value by itself when it has no name, and drops the rest", () => {
    const thinking = { id: "effort", name: "Thinking", category: "thought_level", currentValue: "high", options: [{ group: "g", name: "G", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] }] };
    const mode = { id: "mode", category: "mode", currentValue: "a", options: [{ value: "a" }] };
    expect(readAgentOptions([model, thinking, mode])).toEqual([
      { id: "model", name: "Model", category: "model", current: "auto", values: [{ value: "auto", name: "Auto" }, { value: "opus", name: "opus" }] },
      { id: "effort", name: "Thinking", category: "thought_level", current: "high", values: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
    ]);
  });

  test("malformed options are dropped, never trusted", () => {
    expect(readAgentOptions("nope")).toEqual([]);
    expect(readAgentOptions([{ ...model, id: 5 }, { ...model, currentValue: "x".repeat(201) }, { ...model, options: [{ value: 3 }] }, null])).toEqual([]);
  });

  test("a pick must name an offered option and value", () => {
    expect(agentOptionRefusal(read, { configId: "model", value: "opus" })).toBeUndefined();
    expect(agentOptionRefusal(read, { configId: "model", value: "gpt" })).toBe("Model has no choice gpt.");
    expect(agentOptionRefusal([], { configId: "model", value: "opus" })).toMatch(/^This chat's agent hasn't offered that choice/);
  });

  test("the newest pick per option wins", () => {
    const set = (configId: string, value: string) => ({ type: "agent.option_set", data: { configId, value } }) as StoredEvent;
    expect(agentPicks([set("model", "opus"), set("effort", "low"), set("model", "auto")])).toEqual({ model: "auto", effort: "low" });
  });
});

describe("the composer's pick", () => {
  let desk: ReturnType<typeof startDesk>;
  beforeEach(() => (desk = startDesk()));
  afterEach(() => desk.stop());

  function add(thread: string, type: string, data: object) {
    appendEvent(desk.db, "node-test", desk.deps.clock, { thread, type: type as never, data });
  }
  const pick = (thread: string, value: string) => desk.api(`/api/threads/${thread}/settings`, { agentOption: { configId: "model", value } });
  const picks = (thread: string) => threadEvents(desk.db, thread).filter((event) => event.type === "agent.option_set").map((event) => event.data);

  test("is saved once it is offered, and choosing what is already set writes nothing", async () => {
    add("on-kiro", "thread.created", { title: "K", model: "kiro", effort: "high", system: "", tools: [], provider: "kiro", workspace: desk.deps.defaults.workspace });
    const early = await pick("on-kiro", "opus");
    expect([early.status, await early.text()]).toEqual([409, "This chat's agent hasn't offered that choice. Send it a message first, so desk can read what it offers."]);
    add("on-kiro", "agent.options", { agent: "kiro", options: read });
    expect((await pick("on-kiro", "auto")).status).toBe(200);
    expect((await pick("on-kiro", "opus")).status).toBe(200);
    expect((await pick("on-kiro", "opus")).status).toBe(200);
    expect((await pick("on-kiro", "gpt")).status).toBe(409);
    expect(picks("on-kiro")).toEqual([{ configId: "model", value: "opus" }]);
  });

  test("a chat on a model has no agent choices", async () => {
    add("on-model", "thread.created", { title: "M", model: "fake", effort: "high", system: "", workspace: desk.deps.defaults.workspace });
    add("on-model", "agent.options", { agent: "kiro", options: read });
    expect((await pick("on-model", "opus")).status).toBe(409);
  });
});
