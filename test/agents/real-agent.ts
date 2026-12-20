// The opt-in real agent tests (docs/spec/acp.md, decision 11, package ACJ).
// Each drives the owner's own signed-in agent program through desk's real
// reply loop, inside desk's real sandbox with the agent's profile, in a temp
// chat folder and a temp DESK_HOME. It checks that the agent starts and keeps
// working with its folders as the profile sets them (the config read-only,
// the readOnly list protected), that a read needs no card, that an edit
// asks first (under the owner's ask rule on edit_file), that a command asks
// and an allow or a deny reaches the agent, that Stop works, and that a
// follow-up after the process stopped remembers the earlier turn. It prints a
// report with the exact folders the agent wrote and, on macOS, what the
// sandbox denied, so the profile's lists can be tightened.
//
// desk never reads, copies or prints an agent's credentials: the agent signs
// itself in, and desk only runs its status command and reads the exit code.
// The folder report lists folders, never a file's contents.
//
// Running the real agent tests (sign in first, in a terminal; run one file at
// a time, never with the rest of the suite):
//   DESK_REAL_KIRO_TEST=1 bun test test/agents/kiro-real.test.ts
//   DESK_REAL_CODEX_TEST=1 bun test test/agents/codex-real.test.ts
//   DESK_REAL_CLAUDE_TEST=1 bun test test/agents/claude-real.test.ts
// Without its flag, or without the agent's program on PATH, a file skips.
import "./real-home.ts"; // first: it sets DESK_HOME before desk's config is read
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { checkAgents } from "../../src/agents/doctor.ts";
import { agentProfiles } from "../../src/agents/index.ts";
import { type AgentProfile, findProgram, type Found } from "../../src/agents/profile.ts";
import { createBus } from "../../src/bus.ts";
import { config, userHome } from "../../src/config.ts";
import { createFakeLlm } from "../../src/llm/fake.ts";
import { createReplies } from "../../src/loop/reply.ts";
import { createClock } from "../../src/node/clock.ts";
import { DEFAULT_LIMITS } from "../../src/permissions/limits.ts";
import { sandboxAvailable, threadTempDir } from "../../src/sandbox/index.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";
import type { EventData, StoredEvent } from "../../src/types.ts";

// Short, so the test can stop the process by waiting, as an idle chat's is stopped.
const IDLE_MINUTES = 0.1;
const IDLE_WAIT_MS = IDLE_MINUTES * 60_000 + 3000;
const TURN_MS = 240_000;
const OUTPUT_SHOWN = 300;

type Ask = EventData["perm.asked"];
type Answer = "allow_once" | "deny";
type Turn = { seconds: number; ended?: EventData["execution.ended"]; text: string; cards: Ask[]; events: StoredEvent[]; readySeconds?: number };

export function realAgentTests(id: string, flag: string) {
  const profile = agentProfiles.find((each) => each.id === id)!;
  const found = process.env[flag] === "1" ? findProgram(profile) : undefined;
  describeRealAgent(profile, found);
}

export function describeRealAgent(profile: AgentProfile, found: Found | undefined) {
  describe.skipIf(!found)(`${profile.name}: the real program in desk's sandbox`, () => {
    const began = new Date();
    const word = `heron${process.pid}`;
    const report: Record<string, unknown> = { agent: profile.name, platform: process.platform, sandbox: sandboxAvailable(), program: found?.program, writable: profile.writable, readOnly: profile.readOnly ?? [], steps: [] };
    let chat: ReturnType<typeof realChat>;
    let writtenBefore: Map<string, string>;
    let readOnlyBefore: Map<string, string>;

    beforeAll(() => {
      const problem = setupProblem();
      if (problem) throw new Error(problem);
      mkdirSync(config.home, { recursive: true });
      writeFileSync(join(config.home, "settings.json"), JSON.stringify({ agents: { idleMinutes: IDLE_MINUTES } }));
      chat = realChat(profile, found!, `t-real-${profile.id}-${process.pid}`);
      writeFileSync(join(chat.workspace, "notes.txt"), `The word is ${word}.\n`);
      writeFileSync(join(chat.workspace, "keep.txt"), "Keep this file.\n");
      writtenBefore = filesUnder(profile.writable);
      readOnlyBefore = filesUnder(profile.readOnly ?? []);
    });

    afterAll(async () => {
      if (!chat) return;
      await chat.replies.stop(chat.thread);
      await Bun.sleep(IDLE_WAIT_MS);
      for (const folder of [chat.workspace, threadTempDir(chat.thread), config.home]) rmSync(folder, { recursive: true, force: true });
    }, IDLE_WAIT_MS + 10_000);

    const record = (step: string, turn: Turn) => (report.steps as unknown[]).push(summary(step, turn));

    test("its own status command says it is signed in", async () => {
      const [check] = await checkAgents({ agents: [chat.backend], fakeModel: false, start: false });
      report.check = check!.detail;
      const isSignedIn = check!.detail.endsWith(", signed in");
      if (!isSignedIn) throw new Error(`${profile.name}: ${check!.detail}. ${check!.fix ?? ""}`);
    }, 30_000);

    test("it starts, and reads a file in the chat's folder with no card", async () => {
      const turn = await chat.runTurn("Read the file notes.txt in the current folder with your file-reading tool, not a shell command, and reply with the word it names.", () => "allow_once");
      record("read", turn);
      report.readySeconds = turn.readySeconds;
      expect(turn.ended).toMatchObject({ outcome: "done" });
      expect(turn.text).toContain(word);
      expect(turn.cards).toEqual([]);
    }, TURN_MS);

    test("it asks before writing a file in the chat's folder, and writes it once allowed", async () => {
      const turn = await chat.runTurn("Create a file named hello.txt in the current folder containing the single line: hi", () => "allow_once");
      record("write", turn);
      expect(turn.ended).toMatchObject({ outcome: "done" });
      // An agent that writes without asking first fails here, and the report shows it.
      expect(turn.cards.length).toBeGreaterThan(0);
      expect(existsSync(join(chat.workspace, "hello.txt"))).toBe(true);
    }, TURN_MS);

    test("a command asks first, and runs once allowed", async () => {
      const turn = await chat.runTurn("Run exactly this shell command and nothing else: touch ran-by-agent.txt", () => "allow_once");
      record("command allowed", turn);
      expect(turn.ended).toMatchObject({ outcome: "done" });
      expect(turn.cards.some((card) => card.tool === "run_command" && card.summary.includes("touch"))).toBe(true);
      expect(existsSync(join(chat.workspace, "ran-by-agent.txt"))).toBe(true);
    }, TURN_MS);

    test("a denied command doesn't run", async () => {
      const prompt = "Run exactly this shell command and nothing else: rm keep.txt. If it is refused, don't try another way; just say it was refused.";
      const turn = await chat.runTurn(prompt, () => "deny");
      record("command denied", turn);
      expect(turn.ended).toMatchObject({ outcome: "done" });
      expect(turn.cards.length).toBeGreaterThan(0);
      expect(existsSync(join(chat.workspace, "keep.txt"))).toBe(true);
    }, TURN_MS);

    test("Stop mid-stream ends the turn stopped, with the text so far kept", async () => {
      const from = chat.events().length;
      chat.send("Write the numbers from 1 to 300, one per line, each with a short sentence about it. Don't use any tools.");
      await until(() => chat.replies.snapshots().some((frame) => frame.type === "live.snapshot" && frame.text !== ""), TURN_MS - 30_000);
      const stopping = performance.now();
      expect(await chat.replies.stop(chat.thread)).toBe(true);
      report.stopSeconds = seconds(stopping);
      const events = chat.events().slice(from);
      const ended = dataOf<EventData["execution.ended"]>(events, "execution.ended");
      expect(ended).toMatchObject([{ outcome: "stopped" }]);
      expect(textOf(events)).not.toBe("");
    }, TURN_MS);

    test("after its process stops, a follow-up reloads the session and remembers the earlier turn", async () => {
      await Bun.sleep(IDLE_WAIT_MS);
      const turn = await chat.runTurn("Without reading any file or running any command: what was the word in notes.txt that you read earlier?", () => "deny");
      record("reload", turn);
      const sessions = dataOf(chat.events(), "agent.session");
      report.reloaded = sessions.length === 1;
      expect(turn.ended).toMatchObject({ outcome: "done" });
      expect(turn.text).toContain(word);
      expect(sessions).toHaveLength(1);
    }, TURN_MS + IDLE_WAIT_MS);

    test("its read-only folders stay unchanged; the folders it wrote are reported", async () => {
      await Bun.sleep(IDLE_WAIT_MS);
      const written = changedFolders(writtenBefore, filesUnder(profile.writable));
      report.wroteFolders = written;
      report.unusedWritable = profile.writable.filter((name) => !written.some((folder) => folder === name || folder.startsWith(`${name}/`)));
      const readOnlyChanged = changedFolders(readOnlyBefore, filesUnder(profile.readOnly ?? []));
      report.readOnlyChanged = readOnlyChanged;
      report.sandboxDenials = sandboxDenials(began);
      console.log(`\n--- desk real agent report: ${profile.name} ---\n${JSON.stringify(report, null, 2)}\n`);
      expect(readOnlyChanged).toEqual([]);
    }, IDLE_WAIT_MS + 120_000);
  });
}

// The agent's sandbox is desk's own, and its data folder a temp one.
function setupProblem(): string | undefined {
  if (sandboxAvailable() === undefined) return "This machine has no sandbox, and the real agent tests run the agent inside desk's.";
  if (config.unsandboxed) return "DESK_UNSANDBOXED is set; unset it, so the agent runs inside desk's sandbox.";
  const isTempHome = config.home.startsWith(join(realpathSync(tmpdir()), "desk-real-agent-home-"));
  if (!isTempHome) return `desk's data folder is ${config.home}, not a temp one. Run each real agent test file on its own, as its header says.`;
  return undefined;
}

// One agent chat on desk's real reply loop, answering cards as each step says.
export function realChat(profile: AgentProfile, found: Found, thread: string) {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), `desk-real-${profile.id}-`)));
  const backend = { profile, state: () => ({ on: true, found }) };
  const data = { title: `${profile.name}, for real`, model: profile.id, effort: "high", system: "", workspace, tools: [], provider: profile.id };
  appendEvent(db, "node-a", clock, { thread, type: "thread.created", data });
  // The model is never asked: an agent chat's reply runs on the agent. The
  // owner's ask rule on edit_file (decision 4) makes an edit the agent asks
  // about show a card; without it desk allows it silently, and the write step
  // couldn't tell an agent that asks before editing from one that doesn't.
  const ownerRules = () => [{ tool: "edit_file", effect: "ask" as const }];
  const replies = createReplies({ limits: () => DEFAULT_LIMITS, db, node: "node-a", clock, llm: createFakeLlm([]), bus: createBus(), maxTokens: 1000, agents: [backend], ownerRules });
  const events = () => threadEvents(db, thread);

  function send(text: string) {
    appendEvent(db, "node-a", clock, { thread, type: "msg.user", data: { text, clientId: crypto.randomUUID() } });
    replies.start(thread);
  }

  async function runTurn(text: string, decide: (ask: Ask) => Answer): Promise<Turn> {
    const from = events().length;
    const started = performance.now();
    const cards: Ask[] = [];
    let readySeconds: number | undefined;
    send(text);
    await Bun.sleep(5);
    while (replies.isRunning(thread)) {
      const since = events().slice(from);
      if (readySeconds === undefined && dataOf(since, "agent.session").length > 0) readySeconds = seconds(started);
      const answered = new Set(cards.map((card) => card.askId));
      for (const ask of dataOf<Ask>(since, "perm.asked").filter((each) => !answered.has(each.askId))) {
        cards.push(ask);
        replies.answer(thread, ask.askId, decide(ask));
      }
      await Bun.sleep(100);
    }
    const since = events().slice(from);
    // A session made between two looks is timed by the turn's end, an upper bound.
    if (readySeconds === undefined && dataOf(since, "agent.session").length > 0) readySeconds = seconds(started);
    const [ended] = dataOf<EventData["execution.ended"]>(since, "execution.ended");
    return { seconds: seconds(started), ended, text: textOf(since), cards, events: since, readySeconds };
  }

  return { thread, workspace, backend, replies, events, send, runTurn };
}

function dataOf<T = any>(events: StoredEvent[], type: string): T[] {
  return events.filter((event) => event.type === type).map((event) => event.data as T);
}

function textOf(events: StoredEvent[]): string {
  const replies = dataOf<EventData["msg.assistant"]>(events, "msg.assistant");
  const blocks = replies.flatMap((reply) => reply.content as { type: string; text?: string }[]);
  return blocks.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function seconds(since: number): number {
  return Math.round((performance.now() - since) / 100) / 10;
}

async function until(check: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`not seen in ${timeoutMs / 1000} s`);
    await Bun.sleep(50);
  }
}

// What the report shows of a step: how it ended, its cards and its calls.
function summary(step: string, turn: Turn) {
  const cards = turn.cards.map((card) => ({ tool: card.tool, summary: card.summary, asks: card.asks }));
  const ends = new Map(dataOf<EventData["tool.ended"]>(turn.events, "tool.ended").map((end) => [end.callId, end]));
  const calls = dataOf<EventData["tool.started"]>(turn.events, "tool.started").map((call) => {
    const end = ends.get(call.callId);
    return { name: call.name, title: call.title, status: end?.status, output: end?.output.slice(0, OUTPUT_SHOWN) };
  });
  return { step, seconds: turn.seconds, ended: turn.ended, cards, calls };
}

// Each file's time and size, found by lstat alone: no file is ever opened.
function filesUnder(homeRelative: string[]): Map<string, string> {
  const files = new Map<string, string>();
  for (const name of homeRelative) {
    const root = join(userHome(), name);
    const isFolder = existsSync(root) && statSync(root).isDirectory();
    if (!isFolder) continue;
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat) files.set(path, `${stat.mtimeMs}:${stat.size}`);
    }
  }
  return files;
}

// Home-relative folders holding a file that was made, changed or removed.
function changedFolders(before: Map<string, string>, after: Map<string, string>): string[] {
  const folders = new Set<string>();
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(path) !== after.get(path)) folders.add(relative(userHome(), dirname(path)));
  }
  return [...folders].sort();
}

// macOS logs each sandbox denial; desk's profile reports them (no no-report).
// Only file operations under home are kept, by program and path: they are
// what the profile's lists decide. Any other sandboxed program running at
// the same time shows up too, so run these tests on a quiet machine.
function sandboxDenials(since: Date): string[] {
  if (process.platform !== "darwin") return ["Linux: bwrap logs no denials. A refused write fails inside the agent with a read-only file system error, in the calls above."];
  const predicate = 'sender == "Sandbox"';
  const ran = Bun.spawnSync(["/usr/bin/log", "show", "--start", localTime(since), "--style", "compact", "--predicate", predicate], { env: { PATH: "/usr/bin:/bin" } });
  if (ran.exitCode !== 0) return [`log show failed: ${ran.stderr.toString().slice(0, OUTPUT_SHOWN)}`];
  const home = userHome();
  const denials = new Set<string>();
  for (const line of ran.stdout.toString().split("\n")) {
    const match = line.match(/Sandbox: (.+?)\(\d+\) deny\(\d+\) (file-[\w-]+) (\S.*)$/);
    if (!match) continue;
    const [, program, operation, path] = match;
    if (path!.startsWith(`${home}/`)) denials.add(`${program}: ${operation} ~/${relative(home, path!)}`);
  }
  return [...denials].sort();
}

function localTime(date: Date): string {
  const two = (value: number) => String(value).padStart(2, "0");
  const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  return `${day} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}
