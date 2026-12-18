// A chat pinned to an endpoint on the fake server, run through the real reply
// loop: a tool loop whose stored replies are the recorded output, byte for byte.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../../src/bus.ts";
import { createCannedLlm } from "../../../src/llm/choose.ts";
import { createResponsesStream } from "../../../src/llm/openai/stream.ts";
import { createReplies } from "../../../src/loop/reply.ts";
import { createClock } from "../../../src/node/clock.ts";
import { DEFAULT_LIMITS } from "../../../src/permissions/limits.ts";
import { migrate, openDb } from "../../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../../src/store/events.ts";
import { toApiTools } from "../../../src/tools/registry.ts";
import type { Llm, ToolDef } from "../../../src/types.ts";
import { recorded, recordedOutput, startFakeServer } from "./fake-server.ts";

const readFile: ToolDef = {
  name: "read_file",
  description: "Read a file",
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
  parse: (input) => input,
  kind: "read",
  parallel: true,
  checkpoint: false,
  title: () => "read",
  run: async () => ({ output: "# desk" }),
};
let fake: ReturnType<typeof startFakeServer>;
afterEach(() => fake.stop());

function openaiChat() {
  fake = startFakeServer([recorded("tool-call"), recorded("text-reply")]);
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const endpoint = { id: "ollama", name: "Ollama", kind: "ollama" as const, baseUrl: fake.baseUrl };
  const profile = { systemRole: "system" as const, sendsStore: true, sendsInclude: false };
  const stream = createResponsesStream({ endpoint, profile, apiKey: () => undefined, facts: () => ({ efforts: [] }) });
  const llm: Llm = { listModels: createCannedLlm().listModels, stream };
  const allowAll = () => [{ tool: "*", effect: "allow" as const }];
  const replies = createReplies({ db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, ownerRules: allowAll, tools: [readFile], limits: () => DEFAULT_LIMITS });
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "desk-openai-loop-")));
  const data = { title: "T", model: "gpt-6-astra", effort: "high", system: "Be brief.", workspace, tools: toApiTools([readFile]), provider: "ollama" };
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data });
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "Read the README", clientId: "c1" } });
  replies.start("t1");
  return { db, replies };
}

let chat: ReturnType<typeof openaiChat>;
beforeEach(async () => {
  chat = openaiChat();
  while (chat.replies.isRunning("t1")) await Bun.sleep(2);
});

test("a tool loop on the fake server stores each reply as the recorded output, pinned to its provider", () => {
  const events = threadEvents(chat.db, "t1");
  const stored = events.filter((event) => event.type === "msg.assistant").map((event) => event.data as { provider: string; content: unknown[]; stopReason: string; usage: unknown });

  expect(stored.map((reply) => reply.content)).toEqual([recordedOutput("tool-call"), recordedOutput("text-reply")]);
  expect(stored.map((reply) => [reply.provider, reply.stopReason])).toEqual([["ollama", "tool_use"], ["ollama", "end_turn"]]);
  expect(stored[0]!.usage).toEqual({ input: 12, output: 30, cacheRead: 100, cacheWrite: 8 });
  expect(events.find((event) => event.type === "tool.ended")!.data).toMatchObject({ callId: "call_abc", status: "completed", output: "# desk" });
  expect(events.find((event) => event.type === "execution.ended")!.data).toMatchObject({ outcome: "done" });
});

test("the second request sends the first reply back unchanged, with the call's result, and extends the first", () => {
  const [first, second] = fake.received.map((received) => received.body.input as unknown[]);
  const items = (second as { type: string }[]).map((item) => item.type);

  expect(items).toEqual(["message", "message", "reasoning", "function_call", "function_call_output"]);
  expect(second!.slice(2, 4)).toEqual(recordedOutput("tool-call"));
  expect(second!.at(-1)).toEqual({ type: "function_call_output", call_id: "call_abc", output: "# desk" });
  expect(JSON.stringify(second).startsWith(JSON.stringify(first).slice(0, -1))).toBe(true);
});
