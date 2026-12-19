import { expect, test } from "bun:test";
import { PROFILES } from "../../../src/llm/openai/profiles.ts";
import { type RequestProfile, toResponsesBody } from "../../../src/llm/openai/request.ts";
import { buildRequest, conversationOrder } from "../../../src/loop/request.ts";
import { createClock } from "../../../src/node/clock.ts";
import { migrate, openDb } from "../../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../../src/store/events.ts";
import { redact } from "../../../src/store/redact.ts";
import type { LlmRequest, ModelFacts, ReplyContent } from "../../../src/types.ts";

const openai: RequestProfile = { systemRole: "developer", sendsStore: true, sendsInclude: true };
const chatgpt = PROFILES.chatgpt;
const astra: ModelFacts = { efforts: ["low", "medium", "high"], maxOutput: 8000 };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const readTool = { name: "read_file", description: "Read a file", input_schema: { type: "object" as const, properties: { path: { type: "string" } }, required: ["path"] } };
const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc==" };
const message = (text: string) => ({ type: "message", id: "msg_1", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] });
const call = (id: string, args = '{"path":"a.txt"}') => ({ type: "function_call", id: `fc_${id}`, call_id: id, name: "read_file", arguments: args, status: "completed" });

function request(messages: LlmRequest["messages"], extra: Partial<LlmRequest> = {}): LlmRequest {
  return { provider: "openai", model: "gpt-6-astra", effort: "high", system: "Be brief.", messages, tools: [], maxTokens: 64000, ...extra };
}

test("each part of a request maps to its Responses item", () => {
  const { body, callIds } = toResponsesBody(
    request(
      [
        { role: "user", content: [{ type: "text", text: "Read it" }, { type: "text", text: "now" }] },
        { role: "assistant", content: [reasoning, call("call_1"), message("Reading.")] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "hello", is_error: true }, { type: "text", text: "A note." }] },
        { role: "system", content: [], output_config: { effort: "low" } },
      ],
      { tools: [readTool] },
    ),
    openai,
    astra,
  );

  expect(Object.keys(body)).toEqual(["model", "stream", "input", "store", "include", "reasoning", "max_output_tokens", "tools"]);
  expect(body).toMatchObject({ model: "gpt-6-astra", stream: true, store: false, include: ["reasoning.encrypted_content"], reasoning: { effort: "high" }, max_output_tokens: 8000 });
  expect(body.tools).toEqual([{ type: "function", name: "read_file", description: "Read a file", parameters: readTool.input_schema, strict: false }]);
  expect(body.input).toEqual([
    { type: "message", role: "developer", content: [{ type: "input_text", text: "Be brief." }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "Read it" }, { type: "input_text", text: "now" }] },
    reasoning,
    call("call_1"),
    message("Reading."),
    { type: "function_call_output", call_id: "call_1", output: "hello" },
    { type: "message", role: "user", content: [{ type: "input_text", text: "A note." }] },
    { type: "configuration_update", reasoning: { effort: "low" } },
  ]);
  expect(callIds).toEqual(["call_1"]);
});

test("a server that refuses store, include or effort gets none, and an unknown limit sends none", () => {
  const groq: RequestProfile = { systemRole: "system", sendsStore: false, sendsInclude: false };
  const { body } = toResponsesBody(request([{ role: "user", content: "Hi" }]), groq, { efforts: [] });

  expect(Object.keys(body)).toEqual(["model", "stream", "input"]);
  expect((body.input as { role: string }[])[0]!.role).toBe("system");
});

test("an effort the model doesn't list is not sent, and the output limit never exceeds desk's", () => {
  const { body } = toResponsesBody(request([], { effort: "max", maxTokens: 1000 }), openai, astra);

  expect(body.reasoning).toBeUndefined();
  expect(body.max_output_tokens).toBe(1000);
});

test("arguments that aren't a JSON object go as {}, and the stored reply is left alone", () => {
  const stored = [call("c1", '{"path": '), call("c2", "[1]"), call("c3", '{"path":"b"}')];
  const before = JSON.stringify(stored);
  const { body } = toResponsesBody(request([{ role: "assistant", content: stored }]), openai, astra);

  const sent = (body.input as { arguments?: string }[]).slice(1).map((item) => item.arguments);
  expect(sent).toEqual(["{}", "{}", '{"path":"b"}']);
  expect(JSON.stringify(stored)).toBe(before);
});

// The builder's own sequence: a tool loop, a steer, a note, an effort change and
// a redaction. Each request's input extends the one before, but for a last
// user turn that grew.
test.each([["openai", openai], ["chatgpt", chatgpt]])("the mapped input of each %s request is a prefix of the next one's", (_name, profile) => {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const append = (type: string, data: unknown, parent?: string) => appendEvent(db, "node-a", clock, { thread: "t1", type, data, parent });
  // A reply answers the last item of the request it was made for, as reply.ts stores it.
  const reply = (content: ReplyContent) => {
    const parent = conversationOrder(threadEvents(db, "t1")).at(-1)!.id;
    return append("msg.assistant", { executionId: "e1", provider: "openai", model: "gpt-6-astra", content, stopReason: "tool_use", usage }, parent);
  };
  const inputs: string[] = [];
  const tools = new Set<string>();
  const record = () => {
    const built = buildRequest(threadEvents(db, "t1"), { maxTokens: 64000 });
    const { body } = toResponsesBody({ ...built, tools: [readTool] }, profile, astra);
    inputs.push(JSON.stringify(body.input));
    tools.add(JSON.stringify(body.tools));
  };

  append("thread.created", { title: "T", model: "gpt-6-astra", effort: "high", system: "Be brief.", provider: "openai" });
  const first = append("msg.user", { text: "Read it", clientId: "c1" });
  record();
  reply([reasoning, call("call_1"), message("Reading.")]);
  append("tool.ended", { executionId: "e1", callId: "call_1", status: "completed", output: "hello", ms: 1 });
  append("msg.user", { text: "also b.txt", clientId: "c2" });
  record();
  reply([call("call_2", '{"path":"b.txt"}')]);
  append("tool.ended", { executionId: "e1", callId: "call_2", status: "error", output: "no such file", ms: 1 });
  record();
  reply([reasoning, message("Done.")]);
  append("msg.system", { text: "A note." });
  append("thread.effort_changed", { effort: "low" });
  append("msg.user", { text: "Thanks", clientId: "c3" });
  record();
  reply([message("Welcome.")]);
  append("msg.user", { text: "One more", clientId: "c4" });
  record();
  redact(db, "node-a", clock, first, "leak");
  record();
  append("msg.user", { text: "And again", clientId: "c5" });
  record();

  // The redaction rewrites the first message, so it is the one break in the chain.
  const redactionAt = inputs.length - 2;
  for (let n = 1; n < inputs.length; n++) {
    if (n === redactionAt) continue;
    expect(inputs[n]!.startsWith(inputs[n - 1]!.slice(0, -3))).toBe(true);
    expect(inputs[n]!.length).toBeGreaterThan(inputs[n - 1]!.length);
  }
  expect(inputs[1]).not.toContain("configuration_update");
  expect(inputs[3]).toContain("configuration_update");
  expect(tools.size).toBe(1);
});

test("ChatGPT's tools go in one namespace in the given order, and it sends no output limit", () => {
  const listTool = { name: "list_files", description: "List files", input_schema: { type: "object" as const, properties: {} } };
  const { body } = toResponsesBody(request([{ role: "user", content: "Hi" }], { tools: [readTool, listTool] }), chatgpt, astra);

  expect(body.max_output_tokens).toBeUndefined();
  expect(body.tools).toEqual([
    {
      type: "namespace",
      name: "desk",
      description: "desk's tools",
      tools: [
        { type: "function", name: "read_file", description: "Read a file", parameters: readTool.input_schema, strict: false },
        { type: "function", name: "list_files", description: "List files", parameters: listTool.input_schema, strict: false },
      ],
    },
  ]);
  expect(Object.keys(body)).toEqual(["model", "stream", "input", "store", "include", "reasoning", "tools"]);
});

test("a stored namespaced call goes back unchanged, namespace included", () => {
  const namespaced = { ...call("call_1"), namespace: "desk" };
  const { body, callIds } = toResponsesBody(request([{ role: "assistant", content: [namespaced] }]), chatgpt, astra);

  expect((body.input as unknown[])[1]).toEqual(namespaced);
  expect(callIds).toEqual(["call_1"]);
});

// The recorded bytes of today's bodies: no other kind may drift when ChatGPT's two flags exist.
test("every other kind's request bytes are as before", () => {
  const withTools = request([{ role: "user", content: "Hi" }], { tools: [readTool] });
  const bytesFor = (kind: keyof typeof PROFILES) => JSON.stringify(toResponsesBody(withTools, PROFILES[kind], astra).body);
  const common = '"model":"gpt-6-astra","stream":true,"input":[{"type":"message","role":"ROLE","content":[{"type":"input_text","text":"Be brief."}]},{"type":"message","role":"user","content":[{"type":"input_text","text":"Hi"}]}]';
  const tail = ',"max_output_tokens":8000,"tools":[{"type":"function","name":"read_file","description":"Read a file","parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]},"strict":false}]}';
  const effort = ',"reasoning":{"effort":"high"}';

  expect(bytesFor("openai")).toBe(`{${common.replace("ROLE", "developer")},"store":false,"include":["reasoning.encrypted_content"]${effort}${tail}`);
  expect(bytesFor("ollama")).toBe(`{${common.replace("ROLE", "system")},"store":false${effort}${tail}`);
  expect(bytesFor("groq")).toBe(`{${common.replace("ROLE", "system")}${effort}${tail}`);
  for (const kind of Object.keys(PROFILES) as (keyof typeof PROFILES)[]) {
    if (kind === "chatgpt") continue;
    expect(PROFILES[kind].toolNamespace).toBeUndefined();
    expect(bytesFor(kind)).toContain('"max_output_tokens":8000');
  }
});
