// Observational memory inside a reply (docs/spec/observational-memory.md,
// decisions 4 and 6): background passes beside a tool loop, then a condense
// point between two steps that needs no model call, through createReplies
// on the fake model, which plays the observer itself (OMC).
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { SUMMARY_PROMPT } from "../../src/compaction/prompt.ts";
import { config } from "../../src/config.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { SUMMARY_HEADER } from "../../src/loop/compacted.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { createClock } from "../../src/node/clock.ts";
import { LOG_HEADER } from "../../src/observe/log.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import type { EventData, LlmRequest, ToolDef } from "../../src/types.ts";

const clock = createClock();
const home = realpathSync(mkdtempSync(join(tmpdir(), "desk-observe-loop-")));
const savedHome = config.home;
const allowAll = () => [{ tool: "*", effect: "allow" as const }];
let db: Database;

const events = () => threadEvents(db, "t1");
const ofType = (type: string) => events().filter((event) => event.type === type);

async function until(condition: () => boolean) {
  while (!condition()) await Bun.sleep(1);
}

// Each tool call waits for the pass over its own step, so every pass is
// ready before the next step, as it is when a chat's tools take a while.
const run: ToolDef["run"] = async () => {
  await until(() => ofType("om.observed").length >= ofType("msg.assistant").length);
  return { output: "a page of output" };
};
const probe: ToolDef = { name: "probe", description: "probe", inputSchema: { type: "object" }, parse: (input) => input, kind: "read", parallel: true, title: () => "probe", run };

// settings.json follows config.home, so the owner's own file is never read.
beforeAll(() => {
  config.home = home;
  const settings = { compaction: { flavour: "observational" }, observational: { observeEvery: 2000, condenseAt: 20_000 } };
  writeFileSync(join(home, "settings.json"), JSON.stringify(settings));
});

afterAll(() => {
  config.home = savedHome;
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  const data = { title: "T", model: "fake", effort: "medium", system: "s", workspace: home, tools: toApiTools([probe]) };
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data });
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "go", clientId: "go" } });
});

const isSummaryRequest = (request: LlmRequest) => JSON.stringify(request.messages).includes(SUMMARY_PROMPT);

test("a tool loop on observational memory condenses between steps with no model call, keeping its newest part word for word", async () => {
  // Seven steps, the kth request 3,000 × k tokens, then the answer.
  const steps: FakeTurn[] = Array.from({ length: 7 }, (_, k) => ({ text: "", toolCalls: [{ name: "probe", input: {} }], usage: { input: 3000 * (k + 1), output: 5, cacheRead: 0, cacheWrite: 0 } }));
  steps.push({ text: "Done." });
  const requests: LlmRequest[] = [];
  let summaries = 0;
  // The fake answers the observer's prompt itself, without taking a turn.
  const llm = createFakeLlm((request) => {
    if (isSummaryRequest(request)) return summaries++, { text: "<summary>S.</summary>" };
    return steps[requests.push(request) - 1]!;
  });
  const replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools: [probe], ownerRules: allowAll, retryDelaysMs: [] });
  replies.start("t1");
  await until(() => !replies.isRunning("t1"));

  expect(summaries).toBe(0);
  const [compacted] = ofType("context.compacted");
  const data = compacted!.data as EventData["context.compacted"];
  const fifth = ofType("msg.assistant")[4]!;
  // 21,000 tokens word for word, condensed at the fifth step's request end, which leaves over 4,000.
  expect(data).toMatchObject({ by: "auto", how: "desk", flavour: "observational", through: fifth.parent });
  // The passes were all ready: none was written at the condense point.
  const order = events().filter((event) => !event.type.startsWith("execution."));
  const at = order.findIndex((event) => event.id === compacted!.id);
  expect(order[at - 1]!.type).toBe("tool.ended");

  // Up to the condense point each request extends the one before, passes and all.
  for (let k = 1; k < 7; k++) expect(requests[k]!.messages.slice(0, requests[k - 1]!.messages.length)).toEqual(requests[k - 1]!.messages);
  // Then: the log under the compaction turn's header, and the kept steps word for word.
  const after = requests[7]!.messages;
  const first = (after[0]!.content as { text: string }[])[0]!.text;
  expect(first.startsWith(`${SUMMARY_HEADER}\n\n${LOG_HEADER}`)).toBe(true);
  const kept = requests[6]!.messages.slice(9);
  expect(after.slice(1, 1 + kept.length)).toEqual(kept);
  expect(ofType("execution.ended")[0]!.data).toMatchObject({ outcome: "done" });
});
