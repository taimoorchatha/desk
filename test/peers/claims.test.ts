import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPeerRoutes } from "../../src/http/peers.ts";
import { CLAIM_MS, createClaims } from "../../src/peers/claims.ts";
import { buildRequest } from "../../src/loop/request.ts";
import { appendEvent, threadEvents } from "../../src/store/events.ts";
import { builtinTools } from "../../src/tools/registry.ts";
import type { AppendInput, ToolDef } from "../../src/types.ts";
import { startDesk } from "../http/server.ts";
import { peerDesk, workspaceDir } from "./desk.ts";

const write = (content: string) => ({ text: "", toolCalls: [{ name: "write_file", input: { path: "x.txt", content } }] });
const read = { text: "", toolCalls: [{ name: "read_file", input: { path: "x.txt" } }] };
const outputs = (desk: ReturnType<typeof peerDesk>, id: string) => desk.events(id, "tool.ended").map((data) => data.output);

function sharing() {
  let now = Date.now();
  const desk = peerDesk({ now: () => now });
  const w = workspaceDir();
  desk.chat("a", w);
  desk.chat("b", w);
  desk.chat("c", workspaceDir());
  desk.script("a", write("A's version"), { text: "written" });
  desk.say("a", "write x.txt");
  return { desk, w, later: (ms: number) => (now += ms) };
}

test("a second chat's write to a file another chat claimed is refused, naming that chat; another workspace isn't affected", async () => {
  const { desk, w } = sharing();
  await desk.allIdle("a");
  desk.script("b", read, write("B's version"), { text: "refused" });
  desk.say("b", "write x.txt too");
  desk.script("c", write("C's own"), { text: "ok" });
  desk.say("c", "write x.txt in your workspace");
  await desk.allIdle("b", "c");
  expect(outputs(desk, "b")[1]).toBe('x.txt is being worked on by chat "A" (a). Ask it with ask_chat, send it a note, or wait.');
  expect(readFileSync(join(w, "x.txt"), "utf8")).toBe("A's version");
  expect(outputs(desk, "c")[0]).toStartWith("Created x.txt");
  expect(desk.events("a", "file.claimed")).toEqual([{ path: "x.txt", thread: "a", workspace: w }]);
});

test("a claim lapses 10 minutes after its execution ends, and list_chats shows it until then", async () => {
  const { desk, w, later } = sharing();
  await desk.allIdle("a");
  desk.script("b", { text: "", toolCalls: [{ name: "list_chats", input: {} }] }, { text: "ok" });
  desk.say("b", "who is working on what?");
  await desk.allIdle("b");
  expect(outputs(desk, "b")[0]).toBe(`a  "A"  workspace ${w}  working on x.txt`);

  later(CLAIM_MS - 1000);
  desk.script("b", read, write("B's version"), { text: "refused" });
  desk.say("b", "try now");
  await desk.allIdle("b");
  expect(outputs(desk, "b").at(-1)).toContain("is being worked on by chat");

  later(2000);
  desk.script("b", read, write("B's version"), { text: "written" });
  desk.say("b", "and now?");
  await desk.allIdle("b");
  expect(readFileSync(join(w, "x.txt"), "utf8")).toBe("B's version");
  expect(desk.events("b", "file.claimed")).toHaveLength(1);
});

test("a chat's later execution renews its claim with one event, and its own writes are never refused", async () => {
  const { desk, later } = sharing();
  await desk.allIdle("a");
  later(CLAIM_MS * 2);
  desk.script("a", write("again"), write("and again"), { text: "ok" });
  desk.say("a", "write it twice");
  await desk.allIdle("a");
  expect(outputs(desk, "a").slice(1)).toEqual(["Wrote x.txt (1 lines)", "Wrote x.txt (1 lines)"]);
  expect(desk.events("a", "file.claimed")).toHaveLength(2);
});

test("a command that changes a file another chat claimed leaves a note in both chats", async () => {
  const w = workspaceDir();
  const run = async () => (writeFileSync(join(w, "x.txt"), "B's change"), { output: "ran" });
  const command: ToolDef = { ...builtinTools.find((def) => def.name === "run_command")!, run };
  const tools = builtinTools.map((def) => (def.name === "run_command" ? command : def));
  const changedSince = async () => ["x.txt", "y.txt"];
  const desk = peerDesk({ checkpoint: async () => "commit-1", changedSince }, tools);
  desk.chat("a", w);
  desk.chat("b", w);
  desk.script("a", write("A's version"), { text: "written" });
  desk.say("a", "write x.txt");
  await desk.allIdle("a");
  desk.script("b", { text: "", toolCalls: [{ name: "run_command", input: { command: "sed -i '' s/A/B/ x.txt y.txt" } }] }, { text: "ok" });
  desk.say("b", "change both files");
  await desk.allIdle("b");
  const note = 'The command run by chat "B" (b) changed x.txt, which chat "A" (a) was working on. Rewind can undo it.';
  expect(desk.events("a", "msg.system")).toEqual([{ text: note, shown: true }]);
  expect(desk.events("b", "msg.system")).toEqual([{ text: note, shown: true }]);

  // The owner's flag never reaches the model: the request is the same bytes without it.
  appendEvent(desk.db, "node-a", desk.clock, { thread: "a", type: "msg.user", data: { text: "go on", clientId: "go" } });
  const events = threadEvents(desk.db, "a");
  const unflagged = events.map((event) => (event.type === "msg.system" ? { ...event, data: { text: note } } : event));
  const request = buildRequest(events, { maxTokens: 100 });
  expect(request.messages.at(-1)!.content).toContainEqual({ type: "text", text: note });
  expect(JSON.stringify(request)).toBe(JSON.stringify(buildRequest(unflagged, { maxTokens: 100 })));
});

test("a file its holder edited while another chat's command ran is no clash", async () => {
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  const run = async () => (await finished, { output: "ran, changed nothing" });
  const command: ToolDef = { ...builtinTools.find((def) => def.name === "run_command")!, run };
  const tools = builtinTools.map((def) => (def.name === "run_command" ? command : def));
  const desk = peerDesk({ checkpoint: async () => "commit-1", changedSince: async () => ["x.txt"] }, tools);
  const w = workspaceDir();
  writeFileSync(join(w, "x.txt"), "original\n");
  desk.chat("a", w);
  desk.chat("b", w);
  desk.script("a", { text: "", toolCalls: [{ name: "run_command", input: { command: "sleep 1" } }] }, { text: "ok" });
  desk.say("a", "run a slow command");
  await desk.until(() => desk.events("a", "tool.started").length === 1);
  const edit = { text: "", toolCalls: [{ name: "edit_file", input: { path: "x.txt", old_text: "original", new_text: "B's edit" } }] };
  desk.script("b", read, edit, { text: "done" });
  desk.say("b", "edit x.txt");
  await desk.allIdle("b");
  finish();
  await desk.allIdle("a");
  expect(readFileSync(join(w, "x.txt"), "utf8")).toBe("B's edit\n");
  expect(desk.events("a", "msg.system")).toEqual([]);
  expect(desk.events("b", "msg.system")).toEqual([]);
});

test("the owner's override releases a claim, so another chat may write the file", async () => {
  const server = startDesk({ extraRoutes: (guard, deps) => createPeerRoutes({ ...deps, guard }) });
  const w = workspaceDir();
  const append = (...inputs: AppendInput[]) => inputs.forEach((input) => appendEvent(server.db, "node-test", server.deps.clock, input));
  append({ thread: "a", type: "thread.created", data: { title: "A", model: "m", effort: "medium", system: "s", workspace: w } });
  append({ thread: "a", type: "file.claimed", data: { path: "x.txt", thread: "a", workspace: w } });
  const claims = createClaims({ db: server.db, append, now: Date.now, titleOf: (id) => id.toUpperCase() });
  expect(claims.forThread("b", w).check("x.txt")).toContain('being worked on by chat "A" (a)');
  expect((await server.api("/api/threads/a/peers", { release: "x.txt" })).status).toBe(200);
  expect(claims.forThread("b", w).check("x.txt")).toBeUndefined();
  server.stop();
});
