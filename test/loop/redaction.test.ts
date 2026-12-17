// Redaction on the real reply loop: the next request must hold no secret,
// keep every tool_use paired, and be extended exactly by the one after it.
import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { createBus } from "../../src/bus.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { redact } from "../../src/store/redact.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import type { LlmRequest, ToolDef } from "../../src/types.ts";

// These tests are about the loop, not permissions: every call may run.
const allowAll = () => [{ tool: "*", effect: "allow" as const }];

const SECRET = "sk-test-123";
const clock = createClock();

const shout: ToolDef = {
  name: "shout",
  description: "shout",
  inputSchema: { type: "object" },
  parse: (input) => input as { text: string },
  kind: "execute",
  parallel: false,
  title: (input) => `shout ${input.text}`,
  run: async (input) => ({ output: `${input.text}!` }),
};

function expectPaired(request: LlmRequest) {
  request.messages.forEach((message, n) => {
    const callIds = (message.content as any[]).filter((block) => block.type === "tool_use").map((block) => block.id);
    if (callIds.length === 0) return;
    const next = request.messages[n + 1]!.content as any[];
    expect(next.slice(0, callIds.length).map((block) => block.tool_use_id)).toEqual(callIds);
  });
}

test("after redacting a tool call, its output and a message, no secret is sent and history only grows", async () => {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const data = { title: "T", model: "m", effort: "medium", system: "s", workspace: realpathSync("/tmp"), tools: toApiTools([shout]) };
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data });
  const turns: FakeTurn[] = [{ text: "", toolCalls: [{ name: "shout", input: { text: SECRET } }] }, { text: "shouted" }, { text: "a2" }, { text: "a3" }];
  const requests: LlmRequest[] = [];
  const fake = createFakeLlm(turns);
  const llm = { ...fake, stream: (req: LlmRequest, ...rest: [any, AbortSignal]) => (requests.push(structuredClone(req)), fake.stream(req, ...rest)) };
  const replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools: [shout], ownerRules: allowAll });

  async function ask(text: string) {
    appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text, clientId: text } });
    replies.start("t1");
    while (replies.isRunning("t1")) await Bun.sleep(1);
  }
  const eventOf = (type: string, nth = 0) => threadEvents(db, "t1").filter((event) => event.type === type)[nth]!;

  await ask(`shout ${SECRET}`);
  expect(JSON.stringify(requests[1])).toContain(`${SECRET}!`);
  for (const target of [eventOf("tool.started"), eventOf("tool.ended"), eventOf("msg.user")]) redact(db, "node-a", clock, target, "leak");

  await ask("what did that print?");
  await ask("and again?");
  const [afterRedaction, next] = requests.slice(2);
  expect(JSON.stringify(afterRedaction)).not.toContain(SECRET);
  expectPaired(afterRedaction!);
  expect(afterRedaction!.messages.slice(0, 3)).toMatchObject([
    { role: "user", content: [{ type: "text", text: "[redacted]" }] },
    { role: "assistant", content: [{ type: "text", text: "" }, { type: "tool_use", name: "shout", input: {} }] },
    { role: "user", content: [{ type: "tool_result", content: "[redacted]" }] },
  ]);
  // The request after it is that request plus the new exchange, byte for byte.
  const settled = JSON.stringify(afterRedaction!.messages).slice(0, -1);
  expect(JSON.stringify(next!.messages).startsWith(settled)).toBe(true);
  expect(next!.messages.length).toBe(afterRedaction!.messages.length + 2);
});
