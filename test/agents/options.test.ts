// An agent's model and thinking-level choices: read from what it reports,
// picked by the owner through the composer, and refused when not offered.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentOptionRefusal, agentPicks, optionsForModel, readAgentOptions } from "../../src/agents/options.ts";
import { readRemembered, rememberedFile, rememberOptions } from "../../src/agents/remembered.ts";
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

describe("what agents offered, remembered for new chats", () => {
  const effort = { id: "effortLevel", name: "Effort", category: "thought_level" as const, current: "medium", values: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }] };
  const on = (model: string) => [{ ...read[0]!, current: model }];

  test("options are kept by the model they came with, newest first, and a broken file is no memory", () => {
    const file = join(mkdtempSync(join(tmpdir(), "desk-remembered-")), "agent-options.json");
    expect(readRemembered(file)).toEqual({});
    rememberOptions(file, "kiro", [...on("opus"), effort]);
    rememberOptions(file, "kiro", on("auto"));
    expect(readRemembered(file).kiro).toEqual({ last: "auto", byModel: { auto: on("auto"), opus: [...on("opus"), effort] } });
    writeFileSync(file, "{not json");
    expect(readRemembered(file)).toEqual({});
  });

  test("a model seen before brings its effort; one not seen yet offers only the model", () => {
    const remembered = { last: "auto", byModel: { auto: on("auto"), opus: [...on("opus"), effort] } };
    expect(optionsForModel(remembered).map((option) => option.id)).toEqual(["model"]);
    expect(optionsForModel(remembered, "opus").map((option) => option.id)).toEqual(["model", "effortLevel"]);
    expect(optionsForModel(remembered, "gpt")).toEqual(on("gpt"));
  });
});

describe("a new chat on an agent", () => {
  let desk: ReturnType<typeof startDesk>;
  const kiro = { id: "kiro", name: "Kiro", provider: "kiro", efforts: [], contextWindow: 0 };
  const effort = { id: "effortLevel", name: "Effort", category: "thought_level" as const, current: "medium", values: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }] };
  beforeEach(() => {
    desk = startDesk();
    desk.deps.models = async () => [kiro];
  });
  afterEach(() => desk.stop());

  const start = async (agentPicks?: Record<string, string>) => {
    const res = await desk.api("/api/threads", { model: "kiro", provider: "kiro", agentPicks });
    if (!res.ok) return { status: res.status, text: await res.text() };
    const { id } = (await res.json()) as { id: string };
    return { status: res.status, events: threadEvents(desk.db, id).filter((event) => event.type.startsWith("agent.")).map((event) => [event.type, event.data]) };
  };

  test("with nothing remembered, starts plain, and refuses picks", async () => {
    expect(await start()).toEqual({ status: 200, events: [] });
    expect((await start({ model: "opus" })).status).toBe(400);
  });

  test("starts on the picked model with its effort, or on what was used last", async () => {
    const file = rememberedFile(desk.deps.settingsFile!);
    rememberOptions(file, "kiro", [{ ...read[0]!, current: "opus" }, effort]);
    rememberOptions(file, "kiro", read);
    expect(await start()).toEqual({ status: 200, events: [["agent.options", { agent: "kiro", options: read }], ["agent.option_set", { configId: "model", value: "auto" }]] });
    const onOpus = await start({ model: "opus", effortLevel: "high" });
    expect(onOpus.events!.slice(1)).toEqual([
      ["agent.option_set", { configId: "model", value: "opus" }],
      ["agent.option_set", { configId: "effortLevel", value: "high" }],
    ]);
    expect((await start({ model: "auto", effortLevel: "high" })).status).toBe(400);
  });
});
