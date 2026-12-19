// A fork or child of a connector chat keeps its parent's pinned connector
// tools (docs/spec/connectors.md, decision 5), so its calls still reach the
// server, through a stand-in tool source on the real routes and reply loop.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createMcpClient } from "../../src/connectors/mcp/client.ts";
import { boundTools, pinnedToolDefs, pinServer, type LiveConnectors } from "../../src/connectors/tools.ts";
import { createFakeLlm, type FakeTurn } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { threadEvents } from "../../src/store/events.ts";
import { toolSources, type ToolSource } from "../../src/tools/registry.ts";
import type { EventData, LlmRequest } from "../../src/types.ts";
import { tempFolders } from "../children/kit.ts";
import { type Core, startDesk } from "../http/server.ts";
import { fakeMcp } from "./fake-mcp.ts";

const { ws } = tempFolders();

const NOTION = { id: "notion", name: "Notion" };
const LISTED = [{ name: "notion-search", description: "Search pages.", inputSchema: { type: "object", properties: { query: { type: "string" } } } }];
const server = fakeMcp({ tools: LISTED, call: (name, args) => ({ content: [{ type: "text", text: `${name} found ${JSON.stringify(args)}` }] }) });
const client = createMcpClient(server.transport);
const live: LiveConnectors = { client: () => client, isOff: () => false, secrets: () => [] };
const source: ToolSource = {
  forNewChat() {
    const pin = pinServer(NOTION, boundTools(NOTION, LISTED).tools);
    if (typeof pin === "string") throw new Error(pin);
    return { tools: pinnedToolDefs([pin.pinned], pin.api, live), pinned: { connectors: [pin.pinned] } };
  },
  forPinned: (created) => pinnedToolDefs(created.connectors ?? [], created.tools ?? [], live),
};

let desk: ReturnType<typeof startDesk>;
let replies: ReturnType<typeof createReplies>;
// The registered sources (connectorTools) step aside for the stand-in, and come back after.
const registered = [...toolSources];
beforeEach(() => {
  toolSources.length = 0;
});
afterEach(() => {
  toolSources.splice(0, toolSources.length, ...registered);
  desk.stop();
});

const search = (query: string): FakeTurn => ({ text: "", toolCalls: [{ name: "notion__notion-search", input: { query } }] });
// Each turn searches once for the newest message, then answers.
function model(req: LlmRequest): FakeTurn {
  const last = JSON.stringify(req.messages.at(-1));
  if (last.includes("tool_result")) return { text: "done" };
  if (last.includes("CHILD TASK")) return search("child");
  if (last.includes("start a child")) return { text: "", toolCalls: [{ name: "start_chat", input: { task: "CHILD TASK: search notion", title: "kid" } }] };
  return search("q");
}

async function until(check: () => boolean) {
  for (let i = 0; i < 3000 && !check(); i++) await Bun.sleep(2);
  if (!check()) throw new Error("timed out waiting");
}
const outputs = (thread: string) => threadEvents(desk.db, thread).filter((e) => e.type === "tool.ended").map((e) => (e.data as EventData["tool.ended"]).output);
const createdOf = (thread: string) => threadEvents(desk.db, thread)[0]!.data as EventData["thread.created"];

async function chatWithOneSearch(): Promise<string> {
  const llm = createFakeLlm(model);
  const ownerRules = () => [{ tool: "*", effect: "allow" as const }];
  desk = startDesk({
    replies: (core: Core) => (replies = createReplies({ ...core, node: "node-test", llm, maxTokens: 1000, ownerRules, limits: () => DEFAULT_LIMITS, readEnvFiles: () => false })),
  });
  toolSources.push(source);
  const res = await desk.api("/api/threads", { workspace: ws });
  const { id } = (await res.json()) as { id: string };
  await desk.api(`/api/threads/${id}/messages`, { text: "first", clientId: "c1" });
  await until(() => !replies.isRunning(id) && outputs(id).length === 1);
  expect(outputs(id)[0]).toContain("notion-search found");
  return id;
}

async function expectSearchWorks(thread: string, parent: string) {
  await until(() => !replies.isRunning(thread) && outputs(thread).length >= 1);
  expect(createdOf(thread).connectors).toEqual(createdOf(parent).connectors);
  expect(outputs(thread).at(-1)).toContain("notion-search found");
}

test("a subtask runs its chat's pinned connector tool", async () => {
  const id = await chatWithOneSearch();
  const res = await desk.api(`/api/threads/${id}/subtask`, { text: "sub", clientId: "s1" });
  expect(res.status).toBe(200);
  const { thread } = (await res.json()) as { thread: string };
  await expectSearchWorks(thread, id);
});

test("a Retry branch runs its chat's pinned connector tool", async () => {
  const id = await chatWithOneSearch();
  const first = threadEvents(desk.db, id).find((e) => e.type === "msg.user")!;
  const res = await desk.api(`/api/threads/${id}/branch`, { at: first.id, how: "after", clientId: "b1" });
  expect(res.status).toBe(200);
  const { thread } = (await res.json()) as { thread: string };
  await expectSearchWorks(thread, id);
});

test("a chat the model starts under it runs the same pinned connector tool", async () => {
  const id = await chatWithOneSearch();
  await desk.api(`/api/threads/${id}/messages`, { text: "start a child", clientId: "c2" });
  const kids = () => desk.db.query<{ id: string }, [string]>("SELECT id FROM threads WHERE parent = ?").all(id).map((row) => row.id);
  await until(() => kids().length === 1);
  await expectSearchWorks(kids()[0]!, id);
});
