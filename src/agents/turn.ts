// One reply of a chat on an agent program (docs/spec/acp.md, decisions 2, 3
// and 7). The owner's new messages go to the agent as one prompt, and what it
// streams back becomes desk's events: a msg.assistant for each run of text
// between tool calls, and the agent's tool calls as tool events. reply.ts
// started the execution and records how it ends; everything here writes
// through its writer and asks through its asks, and nothing here tracks
// whether a thread is running.
import type { Database } from "bun:sqlite";
import type { Bus } from "../bus.ts";
import type { createAsks } from "../loop/asks.ts";
import { isBefore } from "../loop/order.ts";
import { conversationOrder } from "../loop/request.ts";
import { DrainedError, flush, type LiveReply, liveText } from "../loop/stream.ts";
import { threadWorkspace } from "../store/events.ts";
import { swappedFolder } from "../tools/paths.ts";
import type { AppendInput, EventData, PeerStart, StoredEvent, ToolDef, ToolDisplay, ToolKind } from "../types.ts";
import { AcpError } from "./acp/client.ts";
import { type ChatToolDeps, deskToolsOf, mcpToolOf, startDeskCalls } from "./desk-tools.ts";
import { agentLimits, builtinAgents } from "./index.ts";
import { type AgentEvent, foldKind, outputOf, readUpdate } from "./acp/updates.ts";
import { type AgentCall, answerPermission, readPermissionRequest } from "./permission.ts";
import type { AgentProfile, Found } from "./profile.ts";
import { type AgentOption, agentPicks, latestAgentOptions } from "./options.ts";
import { type ChatOnAgent, createAgentSessions } from "./sessions.ts";

const MAX_ERROR = 500;
const MAX_TITLE = 500;
const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// An agent desk can run a chat on: its profile, and whether the owner has it
// switched on and where its program is, read as each turn starts.
// missing: when the agent is on but not found, the name of the program desk can't find.
// trustTools: the owner lets it run its tools without asking.
// deskTools: the owner gives it desk's chat tools (src/agents/desk-tools.ts).
export type AgentBackend = { profile: AgentProfile; state(): { on: boolean; found?: Found; missing?: string; trustTools?: boolean; deskTools?: boolean } };
export type AgentBackends = AgentBackend[];

type Ended = EventData["execution.ended"];
type Ledger = { executionId: string; endedCalls: Set<string> };
type TurnReply = LiveReply & Ledger & { stopped: boolean; controller: AbortController; peer?: PeerStart };

// agents defaults to builtinAgents, and limits to settings.json's.
export type AgentTurnDeps = {
  agents?: AgentBackends;
  db: Database;
  bus: Bus;
  eventsOf: (thread: string) => StoredEvent[];
  append: (...inputs: AppendInput[]) => void;
  endCalls: (thread: string, reply: Ledger, results: EventData["tool.ended"][], alongWith?: AppendInput[]) => void;
  asks: Pick<ReturnType<typeof createAsks>, "mayRun" | "askForTool" | "unmappedUnderYolo">;
  isDraining: () => boolean;
  checkpoint?: (workspace: string) => Promise<string>;
  limits?: { maxLive?: number; idleMinutes?: number };
  // Keeps what an agent offered, for the next new chat's panel (src/agents/remembered.ts).
  remember?: (agent: string, options: AgentOption[]) => void;
  // What a desk chat's tool calls get from reply.ts; without it no agent gets desk's chat tools.
  chatTools?: ChatToolDeps;
};

// What desk knows of one of the agent's calls. Updates merge into it, and
// the permission card reads it when the request leaves fields out.
type CallState = AgentCall & { kind: ToolKind; started: boolean; content?: string; display?: ToolDisplay; rawOutput?: string };

export function createAgentTurns(deps: AgentTurnDeps) {
  const agents = deps.agents ?? builtinAgents();
  const byId = new Map(agents.map((agent) => [agent.profile.id, agent]));
  // Made on the first agent turn, so a desk with no agent chat never reads the limits.
  let sessions: ReturnType<typeof createAgentSessions> | undefined;

  function handles(data: EventData["thread.created"]): boolean {
    return data.provider !== undefined && byId.has(data.provider);
  }

  async function run(thread: string, reply: TurnReply, data: EventData["thread.created"]): Promise<Ended> {
    const { executionId } = reply;
    const { profile, state } = byId.get(data.provider!)!;
    const failed = (error: string): Ended => ({ executionId, outcome: "failed", error });
    // A branch from a message or a reply opens a session of its own, carrying
    // what came before as text (#117). A side question or subtask would need
    // desk's own tools declared but never run, which an agent can't do.
    const isPlainBranch = data.branch?.how === "after" || data.branch?.how === "edit";
    const isSideTopic = data.kind === "btw" || (data.branch !== undefined && !isPlainBranch);
    if (isSideTopic) return failed(`This chat runs on ${profile.name}, which keeps its own history, so it can't take a side question or subtask.`);
    const { on, found, trustTools, deskTools } = state();
    if (!on || !found) return failed(`This chat's agent, ${profile.name}, isn't available. Turn it on in Settings, Agents.`);
    const workspace = threadWorkspace(deps.db, thread) ?? "";
    const swapped = swappedFolder(workspace);
    if (swapped) return failed(`${swapped} Move the chat to a folder to go on.`);

    const view = deps.eventsOf(thread);
    const order = conversationOrder(view);
    const prompt = promptOf(thread, view, order);
    const saved = view.findLast((event) => event.type === "agent.session" && (event.data as EventData["agent.session"]).agent === profile.id);
    // A branch's inherited replies were another session's; its transcript note carries them.
    const hadTurns = order.some((item) => item.type === "msg.assistant" && item.thread === thread);
    const chat: ChatOnAgent = { thread, workspace, profile, found, hadTurns, picks: agentPicks(view) };
    if (saved) chat.saved = { sessionId: (saved.data as EventData["agent.session"]).sessionId };
    if (data.namedAgent !== undefined) chat.namedAgent = data.namedAgent;
    const deskDefs = deskTools === true && deps.chatTools ? deskToolsOf(data) : [];
    chat.deskTools = deskDefs.map(mcpToolOf);
    await checkpoint(thread, executionId, workspace);
    // A drain promises no new model request starts, and reply.ts checks only
    // before the turn. One that began meanwhile leaves the reply open, so the
    // next desk sends the message once, rather than a restart cutting it mid-turn.
    if (deps.isDraining()) throw new DrainedError();

    const turn = startTurn(thread, reply, profile, workspace, trustTools === true, order.at(-1)?.id, deskDefs);
    let stopReason: string | null = null;
    const onWaiting = (text: string) => deps.bus.publish({ type: "live.status", thread, executionId, text });
    try {
      sessions ??= createAgentSessions(deps.limits ?? agentLimits());
      const answer = await sessions.run(chat, async (session) => {
        if (session.isNew) recordSession(thread, profile, session.sessionId, workspace, session.note);
        let known = latestAgentOptions(view, profile.id);
        known = recordOptions(thread, profile.id, known, session.options());
        // Starting an agent can take seconds, long enough for a drain to begin.
        if (deps.isDraining()) throw new DrainedError();
        try {
          return await session.prompt(prompt, turn.handlers, reply.controller.signal);
        } finally {
          // The picks applied before the prompt, or the agent's own changes, may have changed them.
          recordOptions(thread, profile.id, known, session.options());
        }
      }, { signal: reply.controller.signal, onWaiting });
      stopReason = answer.stopReason;
    } catch (err) {
      // Anything else (a crash, a sign-out, Stop while starting) reply.ts records.
      if (!(err instanceof AcpError)) throw err;
      if (reply.stopped) return { executionId, outcome: "stopped" };
      return failed(`${profile.name}: ${err.message}`.slice(0, MAX_ERROR));
    } finally {
      turn.writeText(stopReason);
      turn.closeDeskCalls();
    }
    // Stop means stop, whatever the agent answered: its end_turn may have
    // been on the way when session/cancel arrived. Any other end would let a
    // message sent meanwhile start a new turn.
    if (reply.stopped) return { executionId, outcome: "stopped" };
    const ended = endOf(executionId, profile.name, stopReason);
    if (ended.outcome !== "done") return ended;
    turn.endUnreported();
    turn.answerIfSilent(stopReason);
    return ended;
  }

  // A new session, and when the chat had earlier turns, the note that the agent doesn't remember them.
  function recordSession(thread: string, profile: AgentProfile, sessionId: string, cwd: string, note?: string) {
    const writes: AppendInput[] = [{ thread, type: "agent.session", data: { agent: profile.id, sessionId, cwd } }];
    if (note) writes.push({ thread, type: "msg.system", data: { text: note, shown: true } });
    deps.append(...writes);
  }

  // Only a change is written, so a chat's log doesn't grow by one each time its agent restarts.
  function recordOptions(thread: string, agent: string, known: AgentOption[], options: AgentOption[] | undefined): AgentOption[] {
    const isSame = options === undefined || JSON.stringify(known) === JSON.stringify(options);
    if (isSame) return known;
    deps.append({ thread, type: "agent.options", data: { agent, options } });
    deps.remember?.(agent, options);
    return options;
  }

  // The owner's picks, sent now to the chat's agent if it is between turns.
  async function configure(thread: string): Promise<void> {
    if (!sessions) return;
    const view = deps.eventsOf(thread);
    const created = view.find((event) => event.type === "thread.created")?.data as EventData["thread.created"] | undefined;
    const agent = created?.provider;
    if (!agent || !byId.has(agent)) return;
    const options = await sessions.configure(thread, agentPicks(view));
    recordOptions(thread, agent, latestAgentOptions(view, agent), options);
  }

  // One snapshot of the folder before each turn, so "Rewind files to here" undoes what the agent changed.
  async function checkpoint(thread: string, executionId: string, workspace: string) {
    if (!deps.checkpoint) return;
    try {
      const commit = await deps.checkpoint(workspace);
      deps.append({ thread, type: "checkpoint.created", data: { executionId, step: 1, commit, workspace } });
    } catch (err) {
      const reason = (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR);
      deps.append({ thread, type: "checkpoint.failed", data: { executionId, step: 1, workspace, reason } });
    }
  }

  // The state of one turn: the text in flight and the agent's calls.
  function startTurn(thread: string, reply: TurnReply, profile: AgentProfile, workspace: string, trustTools: boolean, firstParent: string | undefined, deskDefs: ToolDef[]) {
    const { executionId } = reply;
    const calls = new Map<string, CallState>();
    let text = "";
    let parent = firstParent;
    let wroteReply = false;

    // Each run of text answers what came before it: the first the owner's
    // message, each later one the run before, as a model's steps do.
    function writeText(stopReason: string | null) {
      if (text === "") return;
      flush(deps.bus, thread, reply);
      const data = { executionId, provider: profile.id, model: profile.id, content: [{ type: "text", text }], stopReason, usage: NO_USAGE };
      deps.append({ thread, type: "msg.assistant", parent, data });
      parent = deps.eventsOf(thread).findLast((event) => event.type === "msg.assistant")?.id;
      wroteReply = true;
      text = "";
      reply.text = "";
    }

    // A turn of tool calls only, or of nothing, still answered the owner's
    // message. With no reply in the log needsReply stays true, and the loop
    // would send the same message to the agent again, with no end.
    function answerIfSilent(stopReason: string | null) {
      if (wroteReply) return;
      const data = { executionId, provider: profile.id, model: profile.id, content: [], stopReason, usage: NO_USAGE };
      deps.append({ thread, type: "msg.assistant", parent, data });
    }

    // desk's id is the agent's within this execution, so an agent that
    // numbers its calls per session can't reuse an id an earlier turn ended.
    function callOf(toolCallId: string): CallState {
      const known = calls.get(toolCallId);
      if (known) return known;
      const call: CallState = { callId: `${executionId}:${toolCallId}`, name: `${profile.id}:other`, title: "other", rawKind: "other", kind: "other", input: undefined, locations: [], started: false };
      calls.set(toolCallId, call);
      return call;
    }

    function setKind(call: CallState, rawKind: string) {
      call.rawKind = rawKind;
      call.kind = foldKind(rawKind);
      call.name = `${profile.id}:${call.kind}`;
      if (!call.title) call.title = rawKind;
    }

    // Text in flight is written first, so the timeline keeps the order.
    function start(call: CallState) {
      if (call.started) return;
      writeText(null);
      call.started = true;
      const data = { executionId, callId: call.callId, name: call.name, title: call.title.slice(0, MAX_TITLE), kind: call.kind, input: call.input };
      deps.append({ thread, type: "tool.started", data });
    }

    // content replaces the old content and its display together; an absent field leaves the old one.
    function report(call: CallState, event: Exclude<AgentEvent, { type: "text" }>) {
      if (event.content !== undefined) {
        call.content = event.content;
        call.display = event.display;
      }
      if (event.rawOutput !== undefined) call.rawOutput = event.rawOutput;
    }

    function onEvent(event: AgentEvent) {
      if (event.type === "text") {
        text += event.text;
        liveText(deps.bus, thread, reply, event.text);
        return;
      }
      const call = callOf(event.callId);
      report(call, event);
      if (event.type === "ended") return end(call, event.status);
      if (event.title) call.title = event.title;
      if (event.input !== undefined) call.input = event.input;
      if (event.locations) call.locations = event.locations;
      if (event.type === "updated") return;
      setKind(call, event.rawKind);
      start(call);
    }

    // A call desk already ended (a deny) keeps its first result.
    function end(call: CallState, status: "completed" | "error") {
      start(call);
      const result: EventData["tool.ended"] = { executionId, callId: call.callId, status, output: outputOf(call), ms: 0 };
      if (call.display) result.display = call.display;
      deps.endCalls(thread, reply, [result]);
    }

    async function onPermission(params: unknown): Promise<unknown> {
      const { call: requested, options } = readPermissionRequest(params);
      const call = callOf(requested.toolCallId);
      if (requested.title) call.title = requested.title;
      if (requested.kind) setKind(call, requested.kind);
      if (requested.rawInput !== undefined) call.input = requested.rawInput;
      if (requested.locations) call.locations = requested.locations;
      start(call);
      return answerPermission(deps, { thread, workspace, profile, trustTools }, reply, call, options);
    }

    // A clean end leaves no call and no card open. A card stays open when a
    // drain cancelled it and the agent went on, or when the agent ended its
    // turn without waiting for the answer; runAndRelease answers open cards
    // only after Stop or a failure. It is answered "cancelled" with the
    // calls' ends, as endOpenCalls does, so the web stops showing it.
    function endUnreported() {
      const open = [...calls.values()].filter((call) => call.started && !reply.endedCalls.has(call.callId));
      const output = `${profile.name} didn't say how this ended.`;
      const results: EventData["tool.ended"][] = open.map((call) => ({ executionId, callId: call.callId, status: "error", output, ms: 0 }));
      const abandoned = `${profile.name} ended its turn before this returned.`;
      for (const callId of deskCalls?.unfinished() ?? []) results.push({ executionId, callId, status: "aborted", output: abandoned, ms: 0 });
      const view = deps.eventsOf(thread);
      const answered = new Set(view.filter((event) => event.type === "perm.answered").map((event) => (event.data as EventData["perm.answered"]).askId));
      const cancelled: AppendInput[] = [];
      for (const event of view) {
        const asked = event.data as EventData["perm.asked"];
        const isOpenAsk = event.type === "perm.asked" && asked.executionId === executionId && !answered.has(asked.askId);
        if (isOpenAsk) cancelled.push({ thread, type: "perm.answered", data: { askId: asked.askId, decision: "cancelled" } });
      }
      deps.endCalls(thread, reply, results, cancelled);
    }

    // The agent's calls of desk's chat tools, written in the timeline as the turn's own.
    const chatTools = deps.chatTools;
    const deskCalls = chatTools && deskDefs.length > 0 ? startDeskCalls({ ...deps, chatTools }, { thread, reply, workspace, defs: deskDefs, writeText: () => writeText(null) }) : undefined;
    const handlers = { onUpdate: (update: unknown) => readUpdate(update).forEach(onEvent), onPermission, onDeskTool: deskCalls?.call };
    return { handlers, writeText, endUnreported, answerIfSilent, closeDeskCalls: () => deskCalls?.close() };
  }

  return { handles, run, configure, stopAll: () => sessions?.stopAll() };
}

// What the agent is sent: the owner's messages it hasn't answered, and
// desk's shown notes since its last reply (such as a rewind's), in the order
// they were written. Text only: every agent takes text blocks.
//
// A chat continuing an imported record (docs/spec/import.md, decision 4)
// also sends its transcript note, which the owner isn't shown, on its first
// turn only: the agent's session remembers it from then on. It goes right
// after the owner's first message, as a model chat's request places it.
//
// A branch (#117) is a new session too, and its first turn sends the notes
// the owner isn't shown in the same way: the transcript up to the fork point
// the fork route stored, and any note it inherited, such as a record's. A
// Retry's message is inherited, so the branch's own notes come after it. An
// ancestor branch's transcript isn't sent: it copies a chat whose events are
// in this view, so the branch's own transcript already holds it. A child
// chat's carry copies another chat, so it goes.
function promptOf(thread: string, view: StoredEvent[], order: StoredEvent[]): { type: "text"; text: string }[] {
  const lastReply = order.findLast((item) => item.type === "msg.assistant");
  const since = lastReply ? order.slice(order.indexOf(lastReply) + 1) : order;
  const unanswered = new Set(since.filter((item) => item.type === "msg.user").map((item) => item.id));
  const created = view.find((event) => event.type === "thread.created")?.data as EventData["thread.created"] | undefined;
  const isFirstTurn = !order.some((item) => item.type === "msg.assistant" && item.thread === thread);
  const startsCarried = created?.continues !== undefined || created?.branch !== undefined;
  const carriesNotes = isFirstTurn && startsCarried;
  const threadsInView = new Set(view.map((event) => event.thread));
  const texts: string[] = [];
  const transcripts: string[] = [];
  for (const event of view) {
    const note = event.type === "msg.system" ? (event.data as EventData["msg.system"]) : undefined;
    const isNewNote = note?.shown === true && (!lastReply || isBefore(lastReply, event));
    const isAncestorTranscript = event.thread !== thread && note?.carried !== undefined && threadsInView.has(note.carried.thread);
    if (unanswered.has(event.id)) texts.push((event.data as EventData["msg.user"]).text, ...transcripts.splice(0));
    else if (isNewNote) texts.push(note!.text);
    else if (carriesNotes && note && !isAncestorTranscript) transcripts.push(note.text);
  }
  texts.push(...transcripts);
  return texts.map((text) => ({ type: "text", text }));
}

// How the prompt's answer ends the execution (docs/spec/acp.md, decision 3).
function endOf(executionId: string, name: string, stopReason: string | null): Ended {
  const limits: Record<string, string> = { max_tokens: "it hit its token limit", max_turn_requests: "it hit its turn limit", refusal: "it refused" };
  if (stopReason === "end_turn") return { executionId, outcome: "done" };
  if (stopReason === "cancelled") return { executionId, outcome: "failed", error: `${name} cancelled the turn` };
  const why = Object.hasOwn(limits, stopReason!) ? limits[stopReason!] : `it ended with ${String(stopReason).slice(0, 100)}`;
  return { executionId, outcome: "done", error: `${name} stopped: ${why}` };
}
