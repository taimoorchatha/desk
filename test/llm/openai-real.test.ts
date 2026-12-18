// The cases docs/spec/providers.md (OH) says must pass on the real OpenAI: a
// tool loop and an effort change in one chat that OpenAI reports no input
// transformation for (a prefix mismatch would show as one), and which models
// take a `configuration_update` item. It calls the paid API, so it runs only
// with DESK_REAL_OPENAI_TEST=1 and OPENAI_API_KEY set in the shell.
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { createCannedLlm } from "../../src/llm/choose.ts";
import { OPENAI_ADDRESS } from "../../src/llm/connection.ts";
import { OPENAI_EFFORT_MESSAGE_MODELS } from "../../src/llm/openai/models.ts";
import { PROFILES } from "../../src/llm/openai/profiles.ts";
import { createResponsesStream } from "../../src/llm/openai/stream.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { createClock } from "../../src/node/clock.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import type { Llm, ToolDef } from "../../src/types.ts";

const apiKey = process.env.OPENAI_API_KEY;
const enabled = process.env.DESK_REAL_OPENAI_TEST === "1" && Boolean(apiKey);

// Every model OpenAI's table lists, so the answer to "which take configuration_update" is complete.
const ALL_MODELS = ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol", "gpt-6.1-terra", "gpt-6-luna"];
// The models desk marks, and one it doesn't, which must also run clean through the top-level effort.
const LOOP_MODELS = [...OPENAI_EFFORT_MESSAGE_MODELS, "gpt-6.2-sol"];

const readFile: ToolDef = {
  name: "read_file",
  description: "Read a file",
  inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  parse: (input) => input,
  kind: "read",
  parallel: true,
  checkpoint: false,
  title: () => "read",
  run: async () => ({ output: "# desk\nA self-hosted AI agent workspace." }),
};

function chatOn(model: string) {
  const endpoint = { id: "openai", name: "OpenAI", kind: "openai" as const, baseUrl: OPENAI_ADDRESS };
  const stream = createResponsesStream({ endpoint, profile: PROFILES.openai, apiKey: () => apiKey });
  const llm: Llm = { listModels: createCannedLlm().listModels, stream, modelFacts: async () => ({ efforts: ["low", "medium", "high"] }) };
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const allowAll = () => [{ tool: "*", effect: "allow" as const }];
  const replies = createReplies({ db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 4000, ownerRules: allowAll, tools: [readFile], limits: () => DEFAULT_LIMITS });
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "desk-openai-real-")));
  const append = (type: string, data: unknown) => appendEvent(db, "node-a", clock, { thread: "t1", type, data });
  append("thread.created", { title: "T", model, effort: "medium", system: "Use tools when asked. Be brief.", workspace, tools: toApiTools([readFile]), provider: "openai" });
  async function send(text: string) {
    append("msg.user", { text, clientId: text });
    replies.start("t1");
    while (replies.isRunning("t1")) await Bun.sleep(50);
  }
  return { db, append, send };
}

for (const model of LOOP_MODELS) {
  test.skipIf(!enabled)(`${model}: a tool loop and an effort change finish with no input transformation`, async () => {
    const chat = chatOn(model);
    await chat.send("Call read_file with path README.md, then tell me its first line.");
    chat.append("thread.effort_changed", { effort: "high" });
    await chat.send("Now say 'done' and nothing else.");

    const events = threadEvents(chat.db, "t1");
    const ended = events.filter((event) => event.type === "execution.ended").map((event) => event.data as { outcome: string; error?: string });
    expect(ended.map((execution) => execution.outcome)).toEqual(["done", "done"]);
    expect(ended.map((execution) => execution.error)).toEqual([undefined, undefined]);
    expect(events.some((event) => event.type === "tool.ended")).toBe(true);
    const replies = events.filter((event) => event.type === "msg.assistant").map((event) => event.data as { inputTransformations?: unknown[] });
    expect(replies.length).toBeGreaterThanOrEqual(3);
    for (const reply of replies) expect(reply.inputTransformations ?? []).toEqual([]);
  }, 300_000);
}

// Sends the item by hand, because desk sends one only to the marked models.
// Only a 400 means the model refuses the item; a rate limit or a server error
// says nothing about it, so those throw and no mark is judged on them.
export async function takesConfigurationUpdate(model: string, post: typeof fetch = fetch): Promise<boolean | null> {
  const message = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
  const input = [message("Say hi."), { type: "configuration_update", reasoning: { effort: "low" } }, message("Say hi again.")];
  const res = await post(`${OPENAI_ADDRESS}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, input, store: false, max_output_tokens: 64 }),
  });
  if (res.ok) return true;
  // A model this key can't use says nothing about the item.
  if (res.status === 404) return null;
  if (res.status === 400) return false;
  throw new Error(`${model}: OpenAI answered ${res.status}, which says nothing about configuration_update; try again later`);
}

test("only a 400 counts as refusing configuration_update", async () => {
  const answering = (status: number) => (async () => new Response("{}", { status })) as unknown as typeof fetch;
  expect(await takesConfigurationUpdate("m", answering(200))).toBe(true);
  expect(await takesConfigurationUpdate("m", answering(400))).toBe(false);
  expect(await takesConfigurationUpdate("m", answering(404))).toBeNull();
  for (const status of [401, 403, 429, 500, 503]) {
    await expect(takesConfigurationUpdate("gpt-x", answering(status))).rejects.toThrow(`gpt-x: OpenAI answered ${status}`);
  }
});

test.skipIf(!enabled)("exactly the models OPENAI_EFFORT_MESSAGE_MODELS marks take a configuration_update item", async () => {
  // One at a time, so eight probes at once don't invite a 429.
  const answers: (readonly [string, boolean | null])[] = [];
  for (const model of ALL_MODELS) answers.push([model, await takesConfigurationUpdate(model)]);
  const accepted = answers.filter(([, takes]) => takes === true).map(([model]) => model);
  const refused = answers.filter(([, takes]) => takes === false).map(([model]) => model);
  const markedButRefused = refused.filter((model) => OPENAI_EFFORT_MESSAGE_MODELS.has(model));
  const acceptedButUnmarked = accepted.filter((model) => !OPENAI_EFFORT_MESSAGE_MODELS.has(model));
  expect(markedButRefused).toEqual([]);
  expect(acceptedButUnmarked).toEqual([]);
}, 120_000);
