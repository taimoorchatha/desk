// The real agent tests' own chat, run here on the fake agent: an edit the
// agent asks about must show a card, so the write step can tell an agent
// that asks before editing from one that edits unasked (acp.md, decision 11).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";
import { fakeAgent, fakeFound } from "./fake-profile.ts";
import { realChat } from "./real-agent.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-real-agent-chat-")));
const home = join(base, "home");
const savedHome = process.env.HOME;
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);

beforeAll(() => {
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
});
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});

const edit = { toolCallId: "e1", title: "Write hello.txt", kind: "edit", locations: [{ path: "hello.txt" }] };
const editDone = { update: { sessionUpdate: "tool_call_update", toolCallId: "e1", status: "completed", content: [{ type: "diff", path: "hello.txt", newText: "hi\n" }] } };
const wrote = { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Wrote it." } } };
const allowOnce = [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }];
const asksFirst = { steps: [{ permission: { toolCall: edit, options: allowOnce } }, editDone, wrote] };
const unasked = { steps: [{ update: { sessionUpdate: "tool_call", ...edit, status: "pending" } }, editDone, wrote] };

test.skipIf(noSandbox)("an edit the agent asks about shows a card; one it makes unasked shows none", async () => {
  const thread = `t-real-chat-${process.pid}`;
  const fake = fakeAgent(thread, { prompts: [asksFirst, unasked] });
  const chat = realChat(fake.profile, fakeFound, thread);
  try {
    const asked = await chat.runTurn("Create hello.txt", () => "allow_once");
    const silent = await chat.runTurn("Create hello.txt again", () => "allow_once");
    expect(asked.cards.map((card) => card.tool)).toEqual(["edit_file"]);
    expect(silent.cards).toEqual([]);
    expect(fake.methods().filter((method) => method === "permission.answer")).toHaveLength(1);
  } finally {
    await chat.replies.stop(thread);
    for (const folder of [chat.workspace, fake.temp]) rmSync(folder, { recursive: true, force: true });
  }
}, 60_000);
