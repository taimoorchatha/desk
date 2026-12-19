// Images in tool results (docs/spec/browser.md, BR7): stored in tool.ended,
// capped per chat through the thread_images projection, and gone on redaction.
import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../src/bus.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { IMAGE_CAP_NOTE, MAX_CHAT_IMAGES } from "../../src/loop/calls.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { createClock } from "../../src/node/clock.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, chatImages, coreMigrations, rebuildProjections, threadEvents } from "../../src/store/events.ts";
import { redact } from "../../src/store/redact.ts";
import { toApiTools } from "../../src/tools/registry.ts";
import type { ToolDef, ToolImage } from "../../src/types.ts";

const clock = createClock();
const image: ToolImage = { mediaType: "image/jpeg", data: "/9j/4AAQSkZJRg==", width: 1280, height: 800 };
const shotTool: ToolDef = {
  name: "screenshot",
  description: "Take a screenshot",
  inputSchema: { type: "object" },
  parse: (input) => input,
  kind: "read",
  parallel: true,
  title: () => "screenshot",
  run: async () => ({ output: "The page.", images: [image] }),
};
let db: Database;

beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
});

const append = (thread: string, type: string, data: unknown) => appendEvent(db, "node-a", clock, { thread, type, data });

async function run(turns: FakeTurn[]) {
  append("t1", "thread.created", { title: "T", model: "m", effort: "medium", system: "s", workspace: realpathSync(mkdtempSync(join(tmpdir(), "desk-images-"))), tools: toApiTools([shotTool]) });
  const allowAll = () => [{ tool: "*", effect: "allow" as const }];
  const replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm: createFakeLlm(turns), bus: createBus(), maxTokens: 1000, tools: [shotTool], ownerRules: allowAll });
  append("t1", "msg.user", { text: "Look", clientId: "c1" });
  replies.start("t1");
  while (replies.isRunning("t1")) await Bun.sleep(1);
}

const results = () => threadEvents(db, "t1").filter((event) => event.type === "tool.ended");
const shots = (count: number): FakeTurn[] => [{ text: "", toolCalls: Array.from({ length: count }, () => ({ name: "screenshot", input: {} })) }, { text: "Done." }];

test("a tool's image is stored in tool.ended and sent after the result's text", async () => {
  await run(shots(1));

  const [ended] = results();
  expect(ended!.data).toMatchObject({ output: "The page.", images: [image] });
  const turn = buildRequest(threadEvents(db, "t1"), { maxTokens: 1000 }).messages[2]!;
  expect(turn.content).toEqual([
    {
      type: "tool_result",
      tool_use_id: (ended!.data as { callId: string }).callId,
      content: [
        { type: "text", text: "The page." },
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: image.data } },
      ],
    },
  ]);
});

test("past the chat's 20 images, a result keeps its text, gets the note and holds no image", async () => {
  await run(shots(MAX_CHAT_IMAGES + 1));

  const data = results().map((event) => event.data as { output: string; images?: ToolImage[] });
  expect(data.filter((result) => result.images?.length === 1)).toHaveLength(MAX_CHAT_IMAGES);
  const dropped = data.filter((result) => result.images === undefined);
  expect(dropped.map((result) => result.output)).toEqual([`The page.\n\n${IMAGE_CAP_NOTE}`]);
  expect(chatImages(db, "t1")).toBe(MAX_CHAT_IMAGES);
});

test("the image count rebuilt from the log equals the live one, after a redaction too", async () => {
  await run(shots(3));
  redact(db, "node-a", clock, results()[0]!, "leak");
  expect(chatImages(db, "t1")).toBe(2);

  rebuildProjections(db);

  expect(chatImages(db, "t1")).toBe(2);
});

test("redacting a call whose input wasn't an object lowers the count by its result's images", () => {
  append("t3", "thread.created", { title: "T", model: "m", effort: "medium", system: "s" });
  const started = append("t3", "tool.started", { executionId: "e1", callId: "c1", name: "screenshot", input: "oops", title: "x", kind: "read" });
  append("t3", "tool.ended", { executionId: "e1", callId: "c1", status: "completed", output: "quoted oops", ms: 1, images: [image] });

  redact(db, "node-a", clock, started, "leak");
  expect(chatImages(db, "t3")).toBe(0);

  rebuildProjections(db);
  expect(chatImages(db, "t3")).toBe(0);
});

test("a branch's images count against its chat's cap", async () => {
  await run(shots(2));
  const branch = { chat: "t1", from: "t1", after: null, through: results()[1]!.id, how: "after" };
  append("t2", "thread.created", { title: "B", model: "m", effort: "medium", system: "s", branch });
  append("t2", "tool.ended", { executionId: "e9", callId: "c9", status: "completed", output: "x", ms: 1, images: [image] });

  expect(chatImages(db, "t1")).toBe(3);
  expect(chatImages(db, "t2")).toBe(3);
});

test("a redacted result holds no image and sends none", async () => {
  await run(shots(1));

  redact(db, "node-a", clock, results()[0]!, "leak");

  expect(results()[0]!.data).not.toHaveProperty("images");
  const bytes = JSON.stringify(buildRequest(threadEvents(db, "t1"), { maxTokens: 1000 }));
  expect(bytes).not.toContain(image.data);
});
