// The case docs/spec/m3.md ("Notes from T") says must pass on the real model:
// an idle thread with a tool result last, whose turn lost its thinking to a
// redaction, with a rewind note added. The API checks every thinking block
// with prefix_mismatch_behavior "error". This calls the paid API, so it runs
// only with DESK_REAL_MODEL_TEST=1 and ANTHROPIC_API_KEY set in the shell.
import { expect, test } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import { realpathSync } from "node:fs";
import { createBus } from "../../src/bus.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { redact } from "../../src/store/redact.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import { runCommandTool } from "../../src/tools/run-command.ts";
import type { Llm, ToolDef } from "../../src/types.ts";

const enabled = process.env.DESK_REAL_MODEL_TEST === "1" && Boolean(process.env.ANTHROPIC_API_KEY);

// The real model, refusing any thinking block whose prefix changed.
function strictModel(): Llm {
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 2 });
  return {
    listModels: async () => [],
    async stream(req) {
      const message = await client.beta.messages.create({
        model: req.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages: req.messages as Anthropic.Beta.BetaMessageParam[],
        tools: req.tools as Anthropic.Beta.BetaTool[],
        thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "error" } },
        output_config: { effort: req.effort },
        betas: ["thinking-binding-controls-2026-08-01"],
      });
      const { input_tokens, output_tokens } = message.usage;
      const usage = { input: input_tokens, output: output_tokens, cacheRead: 0, cacheWrite: 0 };
      return { model: message.model, content: message.content as Anthropic.ContentBlock[], stopReason: message.stop_reason, usage };
    },
  };
}

// The real tool definition, with a run that waits for Stop.
const untilStopped: ToolDef = {
  ...runCommandTool,
  run: (_input, ctx) => new Promise((resolve) => ctx.signal.addEventListener("abort", () => resolve({ output: "stopped" }))),
};

test.skipIf(!enabled)("a stopped thread whose last turn lost its thinking takes a new message on the real model", async () => {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const append = (type: string, data: unknown) => appendEvent(db, "node-a", clock, { thread: "t1", type, data });
  const replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm: strictModel(), bus: createBus(), maxTokens: 8000, tools: [untilStopped] });
  const created = { title: "T", model: "claude-opus-5-5", effort: "high", system: "Use tools when asked.", workspace: realpathSync("/tmp"), tools: toApiTools([untilStopped]) };
  append("thread.created", created);
  const events = (type: string) => threadEvents(db, "t1").filter((event) => event.type === type);
  const idle = async () => {
    while (replies.isRunning("t1")) await Bun.sleep(20);
  };

  const user = append("msg.user", { text: "My key is sk-test-123. Use run_command to run `echo hello`.", clientId: "1" });
  replies.start("t1");
  while (events("tool.started").length === 0 && replies.isRunning("t1")) await Bun.sleep(20);
  await replies.stop("t1");
  const firstTurn = events("msg.assistant")[0]!.data as { content: { type: string }[] };
  // Without thinking in that turn there is nothing to drop, and the case isn't tested.
  expect(firstTurn.content.some((block) => block.type === "thinking")).toBe(true);

  redact(db, "node-a", clock, user, "leaked key");
  append("checkpoint.restored", { checkpointEventId: "c1", files: ["a.txt"] });
  append("msg.system", { text: "The owner rewound workspace files to before step 1; 1 file was restored. Re-read files before editing them." });
  append("msg.user", { text: "Never mind. Just say hi.", clientId: "2" });
  replies.start("t1");
  await idle();

  expect(events("execution.ended").map((event) => event.data)).toMatchObject([{ outcome: "stopped" }, { outcome: "done" }]);
  expect((events("execution.ended")[1]!.data as { error?: string }).error).toBeUndefined();
}, 180_000);
