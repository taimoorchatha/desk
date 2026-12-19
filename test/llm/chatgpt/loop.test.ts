// A ChatGPT chat through the real reply loop and the real connection, on the
// fake sign-in and a fake Responses route reached through fetch, so the code
// keeps OpenAI's real addresses and nothing reaches OpenAI.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBus } from "../../../src/bus.ts";
import { ISSUER } from "../../../src/llm/chatgpt/oauth.ts";
import { createChatGptSession } from "../../../src/llm/chatgpt/session.ts";
import { createConnection } from "../../../src/llm/connection.ts";
import { PLAN_USED_UP } from "../../../src/llm/openai/errors.ts";
import { createReplies } from "../../../src/loop/reply.ts";
import { createClock } from "../../../src/node/clock.ts";
import { DEFAULT_LIMITS } from "../../../src/permissions/limits.ts";
import { migrate, openDb } from "../../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../../src/store/events.ts";
import { toApiTools } from "../../../src/tools/registry.ts";
import type { ToolDef } from "../../../src/types.ts";
import { useFakeHome } from "../fake-api.ts";
import { type FakeReply, recorded, recordedOutput } from "../openai/fake-server.ts";
import { createFakeOAuth, signInThrough } from "./fake-oauth.ts";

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
const OPENAI = "https://api.openai.com/v1";
const failure = (status: number, code: string): FakeReply => ({ status, body: JSON.stringify({ error: { message: "fake", code } }) });

let home: ReturnType<typeof useFakeHome>;
let oauth: ReturnType<typeof createFakeOAuth>;
let replies: FakeReply[];
let sent: { authorization: string | null; body: any }[];
beforeEach(() => {
  home = useFakeHome();
  oauth = createFakeOAuth();
  sent = [];
  const endpoints = [{ id: "chatgpt", name: "ChatGPT", kind: "chatgpt", baseUrl: OPENAI }, { id: "openai", name: "OpenAI", kind: "openai", baseUrl: OPENAI }];
  writeFileSync(join(home.home, "settings.json"), JSON.stringify({ endpoints }));
  writeFileSync(join(home.home, "credentials.json"), JSON.stringify({ keys: { [OPENAI]: { apiKey: "sk-saved-DEMO" } } }), { mode: 0o600 });
});
afterEach(() => home.restore());

// ChatGPT's /responses answers from `replies` in turn; the sign-in goes to the fake OAuth server.
async function route(url: string, init: RequestInit): Promise<Response> {
  if (url.startsWith(ISSUER)) return oauth.fetch(url, init);
  if (url !== `${OPENAI}/responses`) return new Response("", { status: 404 });
  sent.push({ authorization: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) });
  const reply = replies[Math.min(sent.length, replies.length) - 1]!;
  const type = reply.body.startsWith("event:") ? "text/event-stream" : "application/json";
  return new Response(reply.body, { status: reply.status ?? 200, headers: { "content-type": type } });
}

async function chat(answers: FakeReply[]) {
  replies = answers;
  const tokens = await signInThrough(createChatGptSession({ home: home.home, issuer: ISSUER, fetch: oauth.fetch }), oauth);
  const connection = createConnection({ home: home.home, env: { OPENAI_API_KEY: "sk-env-DEMO" }, forceFake: false, fetch: route as any });
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const allowAll = () => [{ tool: "*", effect: "allow" as const }];
  const loop = createReplies({ db, node: "n", clock, llm: connection.llm, bus: createBus(), maxTokens: 1000, ownerRules: allowAll, tools: [readFile], limits: () => DEFAULT_LIMITS, retryDelaysMs: [1] });
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "desk-chatgpt-loop-")));
  const data = { title: "T", model: "gpt-6.2-sol", effort: "high", system: "Be brief.", workspace, tools: toApiTools([readFile]), provider: "chatgpt" };
  appendEvent(db, "n", clock, { thread: "t1", type: "thread.created", data });
  appendEvent(db, "n", clock, { thread: "t1", type: "msg.user", data: { text: "Read the README", clientId: "c1" } });
  loop.start("t1");
  while (loop.isRunning("t1")) await Bun.sleep(2);
  const events = threadEvents(db, "t1");
  const stored = events.filter((event) => event.type === "msg.assistant").map((event) => (event.data as { content: unknown[] }).content);
  const ended = events.find((event) => event.type === "execution.ended")!.data as { executionId: string; outcome: string; error?: string };
  return { tokens, stored, ended };
}
const refreshes = () => oauth.log.filter((entry) => entry.grant_type === "refresh_token").length;

test("a tool loop sends desk's tools in one namespace with the sign-in's token, and stores each reply as returned", async () => {
  const { tokens, stored, ended } = await chat([recorded("tool-call"), recorded("text-reply")]);

  expect(ended).toEqual({ executionId: expect.any(String), outcome: "done" });
  expect(stored).toEqual([recordedOutput("tool-call"), recordedOutput("text-reply")]);
  expect(sent.map((request) => request.authorization)).toEqual([`Bearer ${tokens.access}`, `Bearer ${tokens.access}`]);
  const [first, second] = sent.map((request) => request.body);
  expect(first.tools).toEqual([{ type: "namespace", name: "desk", description: "desk's tools", tools: [expect.objectContaining({ type: "function", name: "read_file" })] }]);
  expect(first).toMatchObject({ store: false, stream: true, model: "gpt-6.2-sol" });
  expect("max_output_tokens" in first).toBe(false);
  expect(first.input.some((item: { role?: string }) => item.role === "system")).toBe(false);
  expect(JSON.stringify(second.input).startsWith(JSON.stringify(first.input).slice(0, -1))).toBe(true);
});

test("a refused token is refreshed once and the request sent once more", async () => {
  const { tokens, stored, ended } = await chat([failure(401, "subscription_sharing_invalid_user"), recorded("text-reply")]);

  expect(ended.outcome).toBe("done");
  expect(stored).toEqual([recordedOutput("text-reply")]);
  expect(refreshes()).toBe(1);
  expect(sent[1]!.authorization).not.toBe(`Bearer ${tokens.access}`);
});

test("a second 401 asks the owner to sign in again, after one refresh", async () => {
  const { ended } = await chat([failure(401, "subscription_sharing_invalid_user")]);

  expect(ended).toMatchObject({ outcome: "failed", error: expect.stringContaining("Sign in to ChatGPT again") });
  expect([sent.length, refreshes()]).toEqual([2, 1]);
});

test("a used-up plan is asked once; an unavailable plan is retried", async () => {
  expect((await chat([failure(429, "subscription_sharing_usage_limit_exceeded")])).ended).toMatchObject({ outcome: "failed", error: PLAN_USED_UP });
  expect(sent).toHaveLength(1);

  sent = [];
  const retried = await chat([failure(503, "subscription_sharing_usage_unavailable"), recorded("text-reply")]);
  expect(retried.ended.outcome).toBe("done");
  expect(sent).toHaveLength(2);
});
