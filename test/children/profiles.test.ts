// start_chat {profile}: a new chat that runs as an agent profile from
// .claude/agents, in its parent's folder and sandbox, never with more than its
// parent, and whose reply comes back as the call's report (issue #23).
import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createChild } from "../../src/children/create.ts";
import { config } from "../../src/config.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { childId } from "../../src/store/lineage.ts";
import type { EventData, LlmRequest, OwnerAsk } from "../../src/types.ts";
import { peerDesk } from "../peers/desk.ts";
import { childDesk, tempFolders } from "./kit.ts";

const { ws, elsewhere } = tempFolders();
const TASK = "Review the diff in a.ts.";
const chatOf = (started: unknown) => (started as { chat: string }).chat;

function homeProfile(file: string, text: string) {
  const dir = join(process.env.HOME!, ".claude", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), text);
  return join(dir, file);
}
const reviewer = homeProfile(
  "reviewer.md",
  "---\nname: reviewer\ndescription: Reviews diffs for bugs\ntools: Read, Grep, Bash(git diff *), WebFetch\neffort: low\nmaxTurns: 3\n---\nYou review code. Report bugs only.\n",
);

test("a profile gives the new chat its role after desk's prompt, its tools cut to the parent's, its effort, and a record of what was left out", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  const started = await createChild(desk.deps, { task: TASK, profile: "reviewer" }, desk.ctx("a", ws));
  const chat = childId("a", "e-a", "call-1");
  const [created] = desk.events(chat, "thread.created") as EventData["thread.created"][];
  expect(created!.system).toStartWith("sys-a\n\n# Agent profile: reviewer\n\n");
  expect(created!.system).toEndWith("It sets your role:\n\nYou review code. Report bugs only.");
  expect(created!.tools!.map((tool) => tool.name)).toEqual(["read_file", "search"]);
  expect(created).toMatchObject({ model: "m", effort: "low", workspace: ws, parent: { thread: "a", by: "model", depth: 1 } });
  const notes = ["left out Bash(git diff *): desk can't limit a tool to some of its calls", "left out WebFetch: desk has no such tool", "ignored maxTurns: desk doesn't act on them yet"];
  expect(created!.profile).toEqual({ name: "reviewer", source: "home", path: reviewer, hash: expect.stringMatching(/^[0-9a-f]{64}$/), notes });
  const line = (started as { line: string }).line;
  expect(line).toStartWith(`Started chat "Review the diff in a.ts." (id ${chat}) under this one as agent profile "reviewer" (home), in ${ws},`);
  expect(line).toContain(`From the profile, desk ${notes.join("; ")}.`);
  expect(desk.started).toEqual([chat]);
});

test("a child can't get a tool its parent lacks, and explore keeps only the reading tools", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  const parentTools = desk.events("a", "thread.created")[0].tools.filter((tool: { name: string }) => tool.name !== "search");
  desk.chat("b", ws, { tools: parentTools });
  await createChild(desk.deps, { task: TASK, profile: "reviewer" }, desk.ctx("b", ws));
  const [fromB] = desk.events(childId("b", "e-b", "call-1"), "thread.created");
  expect(fromB.tools.map((tool: { name: string }) => tool.name)).toEqual(["read_file"]);
  await createChild(desk.deps, { task: TASK, profile: "explore" }, desk.ctx("a", ws, { call: "call-2" }));
  const [explore] = desk.events(childId("a", "e-a", "call-2"), "thread.created");
  expect(explore.tools.map((tool: { name: string }) => tool.name)).toEqual(["list_files", "read_file", "search"]);
  expect(explore.profile).toEqual({ name: "explore", source: "desk", path: "(built into desk)", hash: expect.any(String) });
});

test("general is a chat like its parent: same tools and system byte for byte", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  await createChild(desk.deps, { task: TASK, profile: "general" }, desk.ctx("a", ws));
  const [[parent], [created]] = [desk.events("a", "thread.created"), desk.events(childId("a", "e-a", "call-1"), "thread.created")];
  expect(created.system).toBe(parent.system);
  expect(JSON.stringify(created.tools)).toBe(JSON.stringify(parent.tools));
  expect(created.profile).toMatchObject({ name: "general", source: "desk" });
});

test("a profile's limits written with YAML comments still limit the chat", async () => {
  homeProfile("careful.md", '---\nname: careful\ndescription: Reads only\ndisallowedTools: "Write, Edit" # never change files\npermissionMode: "plan" # read-only\n---\nLook only.\n');
  const desk = childDesk();
  desk.chat("a", ws);
  await createChild(desk.deps, { task: TASK, profile: "careful" }, desk.ctx("a", ws));
  const [careful] = desk.events(childId("a", "e-a", "call-1"), "thread.created");
  const tools = careful.tools.map((tool: { name: string }) => tool.name);
  expect(tools).not.toContain("write_file");
  expect(tools).not.toContain("run_command");
  expect(tools).toContain("read_file");
  expect(careful.profile.notes).toBeUndefined();
});

test("a profile's model alias picks from the list; the call's model and effort win over the profile's", async () => {
  homeProfile("quick.md", "---\nname: quick\ndescription: Fast answers\nmodel: fake\neffort: high\n---\nBe quick.\n");
  const desk = childDesk();
  desk.chat("a", ws);
  await createChild(desk.deps, { task: TASK, profile: "quick" }, desk.ctx("a", ws));
  const [quick] = desk.events(childId("a", "e-a", "call-1"), "thread.created");
  expect(quick).toMatchObject({ model: "fake", effort: "high" });
  expect(quick.system).toContain("You run on Fake (fake) from Anthropic.");
  await createChild(desk.deps, { task: TASK, profile: "quick", model: "m", effort: "medium" }, desk.ctx("a", ws, { call: "call-2" }));
  expect(desk.events(childId("a", "e-a", "call-2"), "thread.created")[0]).toMatchObject({ model: "m", effort: "medium" });
});

// A chat on an agent starts its child where a new chat would (create.test.ts), and a profile still shapes it.
test("from a chat on an agent, a profile's model and effort win over the owner's defaults for new chats", async () => {
  homeProfile("quick.md", "---\nname: quick\ndescription: Fast answers\nmodel: fake\neffort: high\n---\nBe quick.\n");
  const desk = childDesk();
  desk.chat("a", ws, { provider: "kiro", model: "kiro", effort: "medium" });
  const listed = await desk.deps.llm.listModels();
  desk.deps.llm.listModels = async () => [...listed, { id: "other", name: "Other", contextWindow: 1000, efforts: ["low", "high"] }];
  const settingsFile = join(config.home, "settings.json");
  writeFileSync(settingsFile, JSON.stringify({ defaults: { model: "other", effort: "high" } }));
  try {
    const quick = await createChild(desk.deps, { task: TASK, profile: "quick" }, desk.ctx("a", ws));
    expect(desk.events(chatOf(quick), "thread.created")[0]).toMatchObject({ model: "fake", effort: "high", profile: { name: "quick" } });
    // A profile that names no model keeps the owner's default, with its own effort.
    const review = await createChild(desk.deps, { task: TASK, profile: "reviewer" }, desk.ctx("a", ws, { call: "call-2" }));
    expect(desk.events(chatOf(review), "thread.created")[0]).toMatchObject({ model: "other", effort: "low", profile: { name: "reviewer" } });
  } finally {
    rmSync(settingsFile, { force: true });
  }
});

test("an unknown profile starts nothing and lists what the chat can name; a follow-up can't change a chat's profile", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  const unknown = await createChild(desk.deps, { task: TASK, profile: "nope" }, desk.ctx("a", ws));
  const refused = (unknown as { refused: string }).refused;
  expect(refused).toStartWith('This chat can\'t use an agent profile named "nope", so no chat was started. The agent profiles this chat can name:\n- general (desk):');
  expect(refused).toContain("- reviewer (home): Reviews diffs for bugs");
  const followUp = await createChild(desk.deps, { task: TASK, chat: "c1", profile: "reviewer" }, desk.ctx("a", ws));
  expect(followUp).toEqual({ refused: "A chat keeps the agent profile it started as; leave profile out to give it its next task." });
  expect(desk.started).toEqual([]);
});

// Each role says "It sets your role", so two in one prompt contradict each other.
test("a chat started as a profile that starts another gets only the second role; general keeps the first", async () => {
  homeProfile("lead.md", "---\nname: lead\ndescription: Leads\n---\nSplit the work and delegate it.\n");
  homeProfile("tester.md", "---\nname: tester\ndescription: Tests\n---\nYou only write tests. Never delegate.\n");
  const desk = childDesk();
  desk.chat("a", ws);
  await createChild(desk.deps, { task: TASK, profile: "lead" }, desk.ctx("a", ws));
  const lead = childId("a", "e-a", "call-1");
  desk.append({ thread: lead, type: "execution.started", data: { executionId: "e-lead" } });
  await createChild(desk.deps, { task: TASK, profile: "tester" }, desk.ctx(lead, ws, { call: "call-2" }));
  const [tester] = desk.events(childId(lead, "e-lead", "call-2"), "thread.created");
  expect(tester.system).toEndWith("It sets your role:\n\nYou only write tests. Never delegate.");
  expect(tester.system).not.toContain("Agent profile: lead");
  expect(tester.system).not.toStartWith("sys-a");
  await createChild(desk.deps, { task: TASK, profile: "general" }, desk.ctx(lead, ws, { call: "call-3" }));
  const [general] = desk.events(childId(lead, "e-lead", "call-3"), "thread.created");
  expect(general.system).toBe(desk.events(lead, "thread.created")[0].system);
});

test("the owner's card for a folder outside names the profile", async () => {
  const desk = childDesk();
  desk.chat("a", ws);
  const asked: OwnerAsk[] = [];
  await createChild(desk.deps, { task: TASK, profile: "reviewer", folder: elsewhere, title: "Review" }, desk.ctx("a", ws, { ask: async (request) => (asked.push(request), false) }));
  expect(asked[0]!.summary).toBe(`start chat "Review" as agent profile "reviewer" on m, in ${elsewhere}\n\n${TASK}`);
});

test("on the real loop, the child runs as the profile and its reply is the parent's report", async () => {
  const requests: LlmRequest[] = [];
  const llm = createFakeLlm((req) => {
    requests.push(structuredClone(req));
    const isChild = req.system.includes("# Agent profile: reviewer");
    if (isChild) return { text: "One bug: a.ts:3 divides by zero." };
    const hasReport = JSON.stringify(req.messages).includes("divides by zero");
    if (hasReport) return { text: "The reviewer found one bug." };
    return { text: "", toolCalls: [{ name: "start_chat", input: { task: TASK, title: "Review", profile: "reviewer", wait: true } }] };
  });
  const desk = peerDesk({ llm });
  desk.chat("a", ws, "Parent");
  desk.say("a", "review it");
  await desk.allIdle("a");
  const child = requests.find((req) => req.system.includes("# Agent profile: reviewer"))!;
  expect(child.tools!.map((tool) => tool.name)).toEqual(["read_file", "search"]);
  const [report] = desk.events("a", "tool.ended");
  expect(report.output).toStartWith('Reply from chat "Review"');
  expect(report.output).toEndWith("\n\nOne bug: a.ts:3 divides by zero.");
  expect(desk.events("a", "msg.assistant").at(-1).content).toMatchObject([{ type: "text", text: "The reviewer found one bug." }]);
});
