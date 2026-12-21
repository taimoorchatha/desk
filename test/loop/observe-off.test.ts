// G575, observational memory turned off (docs/spec/observational-memory.md,
// "Turned off"): with the observe package in disabledPackages, a chat that
// chose observational memory is no longer observed and condenses with the
// summary, while the observations it was already condensed into are still
// sent. Through createReplies on the fake model, which plays the observer.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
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
const home = realpathSync(mkdtempSync(join(tmpdir(), "desk-observe-off-")));
const savedHome = config.home;
const allowAll = () => [{ tool: "*", effect: "allow" as const }];
const observational = { observeEvery: 2000, condenseAt: 20_000 };
let db: Database;
// While on, each tool call waits for the pass over its own step, so the passes
// are ready before the next step; once the package is off none will come.
let waitForPasses = true;

const events = () => threadEvents(db, "t1");
const ofType = (type: string) => events().filter((event) => event.type === type);
const writeSettings = (settings: object) => writeFileSync(join(home, "settings.json"), JSON.stringify(settings));

async function until(condition: () => boolean) {
  while (!condition()) await Bun.sleep(1);
}

const run: ToolDef["run"] = async () => {
  if (waitForPasses) await until(() => ofType("om.observed").length >= ofType("msg.assistant").length);
  return { output: "a page of output" };
};
const probe: ToolDef = { name: "probe", description: "probe", inputSchema: { type: "object" }, parse: (input) => input, kind: "read", parallel: true, title: () => "probe", run };

// settings.json follows config.home, so the owner's own file is never read.
beforeAll(() => {
  config.home = home;
});

afterAll(() => {
  config.home = savedHome;
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  waitForPasses = true;
  writeSettings({ observational });
  db = openDb(":memory:");
  migrate(db, coreMigrations);
  const data = { title: "T", model: "fake", effort: "medium", system: "s", workspace: home, tools: toApiTools([probe]) };
  appendEvent(db, "node-a", clock, { thread: "t1", type: "thread.created", data });
  // The chat chose observational memory itself, as the meter's switch does.
  appendEvent(db, "node-a", clock, { thread: "t1", type: "compaction.chat_set", data: { flavour: "observational" } });
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "go", clientId: "go" } });
});

const isSummaryRequest = (request: LlmRequest) => JSON.stringify(request.messages).includes("Write a summary of this conversation so far.");
const firstText = (request: LlmRequest) => (request.messages[0]!.content as { text: string }[])[0]!.text;
const step = (input: number): FakeTurn => ({ text: "", toolCalls: [{ name: "probe", input: {} }], usage: { input, output: 5, cacheRead: 0, cacheWrite: 0 } });

test("G575: with the observe package off, old observations are still sent, no pass runs, and new condensing uses the summary", async () => {
  // Seven steps, the kth request 3,000 × k tokens, condense into observations
  // at the fifth (as G562); then, package off, four steps up to 40,000.
  const turns: FakeTurn[] = Array.from({ length: 7 }, (_, k) => step(3000 * (k + 1)));
  turns.push({ text: "Done." });
  turns.push(step(10_000), step(20_000), step(30_000), step(40_000), { text: "Done again." });
  const requests: LlmRequest[] = [];
  const summaries: LlmRequest[] = [];
  // A summary, written in the background or at the trigger, takes no turn.
  const llm = createFakeLlm((request) => {
    if (isSummaryRequest(request)) return summaries.push(request), { text: "<summary>S.</summary>" };
    return turns[requests.push(request) - 1]!;
  });
  const replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm, bus: createBus(), maxTokens: 1000, tools: [probe], ownerRules: allowAll, retryDelaysMs: [] });
  replies.start("t1");
  await until(() => !replies.isRunning("t1"));

  const [intoObservations] = ofType("context.compacted");
  expect(intoObservations!.data).toMatchObject({ flavour: "observational" });
  const passesBefore = ofType("om.observed").length;
  expect(passesBefore).toBeGreaterThan(0);

  // Turned off, with no restart: settings.json is read at call time. A
  // 40,000-token window puts the trigger at 32,000.
  waitForPasses = false;
  writeSettings({ observational, disabledPackages: ["observe"], compaction: { windows: { fake: 40_000 } } });
  appendEvent(db, "node-a", clock, { thread: "t1", type: "msg.user", data: { text: "more", clientId: "more" } });
  replies.start("t1");
  await until(() => !replies.isRunning("t1"));
  await Bun.sleep(20);

  // The chat's earlier condensing is still sent, under the same header.
  const firstOff = requests[8]!;
  expect(firstText(firstOff).startsWith(`${SUMMARY_HEADER}\n\n${LOG_HEADER}`)).toBe(true);
  // No background pass ran, though 30,000 tokens went by unobserved.
  expect(ofType("om.observed")).toHaveLength(passesBefore);
  // Not condensed early at condenseAt: the next one waited for the window's trigger, as a summary.
  const compactions = ofType("context.compacted");
  expect(compactions).toHaveLength(2);
  const summary = compactions[1]!.data as EventData["context.compacted"];
  expect(summary).toMatchObject({ how: "desk" });
  expect(summary).not.toHaveProperty("flavour");
  expect(summaries.length).toBeGreaterThan(0);
  // The observations stood in up to the 40,000-token step; the summary after it.
  expect(requests).toHaveLength(13);
  expect(firstText(requests[11]!)).toContain(LOG_HEADER);
  expect(firstText(requests[12]!)).toBe(`${SUMMARY_HEADER}\n\nS.`);
  expect(ofType("execution.ended").at(-1)!.data).toMatchObject({ outcome: "done" });
});
