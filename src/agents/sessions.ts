// One live agent process per chat (docs/spec/acp.md, decision 7). A chat's
// first turn starts its program and opens its session. Later turns reuse the
// process until the chat moves folder, the sandbox's switch changes, the
// process exits or sits idle, or a new chat needs its place under the cap on
// live processes.
import packageJson from "../../package.json";
import { unsandboxedBy } from "../sandbox/index.ts";
import { AcpError } from "./acp/client.ts";
import { type DeskMcp, type McpCallResult, type McpServerEntry, type McpTool, startDeskMcp, textResult } from "./desk-mcp.ts";
import { type AgentOption, readAgentOptions } from "./options.ts";
import { type AgentProcess, startAgentProcess } from "./process.ts";
import type { AgentProfile, Found } from "./profile.ts";

const PROTOCOL_VERSION = 1;
const SIGNED_OUT = -32000;
const STOP_GRACE_MS = 3000;
const CANCELLED = { outcome: { outcome: "cancelled" } };
// Issue #52 measured about 520 MB per Kiro chat.
const DEFAULT_MAX_LIVE = 3;
const DEFAULT_IDLE_MINUTES = 5;
// desk records the id in the chat's log and resends it on every prompt.
const MAX_SESSION_ID = 200;
const BETWEEN_TURNS = textResult("This chat isn't answering a message now, so desk ran nothing.", true);

// The turn can't go on, and the message says why in the owner's words.
export class AgentFailed extends Error {}

export type ChatOnAgent = {
  thread: string;
  workspace: string;
  profile: AgentProfile;
  found: Found;
  saved?: { sessionId: string }; // from the chat's newest agent.session
  hadTurns: boolean;
  picks?: Record<string, string>; // the owner's agent.option_set picks, by option id
  namedAgent?: string; // the chat's named agent, which a new session starts on (thread.created)
  // desk's chat tools, offered through desk's own MCP server; none when the
  // owner's switch is off or the chat pinned none (src/agents/desk-tools.ts).
  deskTools?: McpTool[];
};

export type TurnHandlers = {
  onUpdate(update: unknown): void;
  onPermission(params: unknown): Promise<unknown>;
  onDeskTool?(name: string, input: unknown): Promise<McpCallResult>;
};

export type AgentSession = {
  sessionId: string;
  isNew: boolean; // the caller records it as an agent.session event
  note?: string; // the caller shows it in the chat
  options(): AgentOption[] | undefined; // what the agent offers now, once it has said
  prompt(blocks: unknown[], handlers: TurnHandlers, signal?: AbortSignal): Promise<{ stopReason: string }>;
};

type Turn = { handlers: TurnHandlers; signal?: AbortSignal };
type Live = {
  agent: AgentProcess;
  profile: AgentProfile;
  workspace: string;
  sessionId: string;
  turn?: Turn;
  busy: boolean; // from its start until its turn ends; a busy process is never stopped to make room
  lastUse: number; // a count, not a time: two turns can end in the same millisecond
  idleTimer?: Timer;
  reported?: unknown; // the configOptions the agent sent as its session opened
  options?: AgentOption[]; // what it offers now: an option such as effort can come and go with the model
  applied: Map<string, string>; // each option's value as the agent last said or was told
  desk?: DeskMcp; // desk's MCP server for this process's session, stopped with it
  deskTools: string; // the names of the tools it offers, so a change starts a new process
};
export type Waiting = { signal?: AbortSignal; onWaiting?(status: string): void };
type Opened = { isNew: boolean; note?: string };
type Capabilities = { loadSession?: unknown; sessionCapabilities?: { resume?: unknown } };

export function createAgentSessions(limits: { maxLive?: number; idleMinutes?: number } = {}) {
  const maxLive = limits.maxLive ?? DEFAULT_MAX_LIVE;
  const idleMs = (limits.idleMinutes ?? DEFAULT_IDLE_MINUTES) * 60_000;
  const live = new Map<string, Live>();
  const waiters = new Set<() => void>();
  let uses = 0;

  function start(chat: ChatOnAgent): Live {
    let agent: AgentProcess;
    try {
      agent = startAgentProcess(chat.profile, chat.found, chat, {
        requests: { "session/request_permission": (params) => askOwner(entry, params) },
        onNotification: (method, params) => {
          const isOurs = method === "session/update" && isThisSession(entry, params);
          if (!isOurs) return;
          const update = (params as { update?: { sessionUpdate?: unknown; configOptions?: unknown } }).update;
          if (update?.sessionUpdate === "config_option_update") adopt(entry, update.configOptions);
          entry.turn?.handlers.onUpdate(update);
        },
      });
    } catch (err) {
      throw new AgentFailed(`${chat.profile.name} couldn't start: ${(err as Error).message}`);
    }
    const entry: Live = { agent, profile: chat.profile, workspace: chat.workspace, sessionId: "", busy: true, lastUse: ++uses, applied: new Map(), deskTools: toolNames(chat) };
    live.set(chat.thread, entry);
    void agent.exited.then(() => {
      clearTimeout(entry.idleTimer);
      entry.desk?.stop();
      if (live.get(chat.thread) === entry) live.delete(chat.thread);
      wakeWaiters();
    });
    return entry;
  }

  // A request outside a turn, such as one during a load's replay, gets no card.
  // Stop answers an open one "cancelled" at once, as ACP asks, whatever the card does.
  async function askOwner(entry: Live, params: unknown): Promise<unknown> {
    const turn = entry.turn;
    const isOpen = turn && !turn.signal?.aborted && isThisSession(entry, params);
    if (!isOpen) return CANCELLED;
    const stopped = new Promise((resolve) => turn.signal?.addEventListener("abort", () => resolve(CANCELLED), { once: true }));
    return Promise.race([turn.handlers.onPermission(params), stopped]);
  }

  // Every request goes through here, so a dead process or a sign-out reads the same everywhere.
  async function call(entry: Live, method: string, params: unknown): Promise<any> {
    try {
      return await entry.agent.client.request(method, params);
    } catch (err) {
      if (err instanceof AcpError && err.code === SIGNED_OUT) throw new AgentFailed(signedOut(entry.profile));
      if (err instanceof AcpError) throw err;
      entry.agent.stop(); // its output ended; make sure the program has too
      throw new AgentFailed(await entry.agent.exited);
    }
  }

  // No fs or terminal capabilities: the agent uses its own tools, inside the sandbox.
  async function open(entry: Live, chat: ChatOnAgent): Promise<Opened> {
    const name = chat.profile.name;
    const clientCapabilities = { fs: { readTextFile: false, writeTextFile: false }, terminal: false };
    const clientInfo = { name: "desk", version: packageJson.version };
    const init = await call(entry, "initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities, clientInfo });
    if (init?.protocolVersion !== PROTOCOL_VERSION) {
      throw new AgentFailed(`${name} speaks ACP version ${String(init?.protocolVersion).slice(0, 20)}, and desk speaks version ${PROTOCOL_VERSION}.`);
    }
    await checkSignedIn(entry);
    const mcpServers = await deskServers(entry, chat);
    const isReopened = await reopen(entry, chat, init.agentCapabilities ?? {}, mcpServers);
    let notFound: string | undefined;
    if (!isReopened) {
      // A reopened session is already on its named agent.
      const { namedAgent, profile } = chat;
      const named = namedAgent !== undefined && profile.namedAgentParams ? profile.namedAgentParams(namedAgent) : undefined;
      const created = await call(entry, "session/new", { cwd: chat.workspace, mcpServers, ...named });
      const isUsableId = typeof created?.sessionId === "string" && created.sessionId.length <= MAX_SESSION_ID;
      if (!isUsableId) throw new AgentFailed(`${name} gave no usable session id.`);
      entry.sessionId = created.sessionId;
      entry.reported = created.configOptions;
      if (named) notFound = namedAgentMissing(chat, created?.modes);
    }
    await setAskingMode(entry);
    // An agent that sent no config options at all leaves desk with what it last knew.
    if (entry.reported !== undefined) adopt(entry, entry.reported);
    if (isReopened) return { isNew: false };
    const forgot = chat.hadTurns ? `${name} started a new session, so it doesn't remember this chat's earlier turns.` : undefined;
    const note = [forgot, notFound].filter(Boolean).join(" ") || undefined;
    return { isNew: true, note };
  }

  // The agent's named agents are its modes (Kiro's `/agent` changes the mode).
  // An agent that reports another mode current didn't take the pick: Kiro
  // stays on its default agent when it has none by that name.
  function namedAgentMissing(chat: ChatOnAgent, modes: unknown): string | undefined {
    const current = (modes as { currentModeId?: unknown } | undefined)?.currentModeId;
    const isOther = typeof current === "string" && current !== chat.namedAgent;
    if (!isOther) return undefined;
    return `${chat.profile.name} has no agent named "${chat.namedAgent}" it could load here, so this chat runs on its default agent.`;
  }

  // desk never calls `authenticate`: the owner signs in in their own terminal.
  async function checkSignedIn(entry: Live): Promise<void> {
    try {
      const answer = await call(entry, "auth/status", {});
      if (answer?.status === "unauthenticated") throw new AgentFailed(signedOut(entry.profile));
    } catch (err) {
      if (!(err instanceof AcpError)) throw err; // an agent without auth/status
    }
  }

  // desk's chat tools, through desk's own MCP server for this session. Its
  // calls go to the turn in progress; one between turns runs nothing.
  async function deskServers(entry: Live, chat: ChatOnAgent): Promise<McpServerEntry[]> {
    const tools = chat.deskTools ?? [];
    if (tools.length === 0) return [];
    const { name } = chat.profile;
    let desk: DeskMcp;
    try {
      desk = await startDeskMcp(chat, tools, (tool, input) => callDeskTool(entry, tool, input));
    } catch (err) {
      const off = `To go on without them, turn off "Give ${name} desk's chat tools" in Settings, Agents.`;
      throw new AgentFailed(`desk's chat tools couldn't start for ${name}: ${(err as Error).message}. ${off}`);
    }
    // The process may have gone while the server started, and its exit then found none to stop.
    if (live.get(chat.thread) !== entry) {
      desk.stop();
      throw new AgentFailed(await entry.agent.exited);
    }
    entry.desk = desk;
    return [desk.server];
  }

  function callDeskTool(entry: Live, name: string, input: unknown): Promise<McpCallResult> {
    const turn = entry.turn;
    const onDeskTool = turn?.signal?.aborted ? undefined : turn?.handlers.onDeskTool;
    if (!onDeskTool) return Promise.resolve(BETWEEN_TURNS);
    return onDeskTool(name, input);
  }

  // Resume replays nothing. A load's replay arrives before any turn listens, so it is dropped.
  async function reopen(entry: Live, chat: ChatOnAgent, capabilities: Capabilities, mcpServers: McpServerEntry[]): Promise<boolean> {
    if (!chat.saved) return false;
    const { sessionId } = chat.saved;
    const params = { sessionId, cwd: chat.workspace, mcpServers };
    const canResume = Boolean(capabilities.sessionCapabilities?.resume);
    const canLoad = capabilities.loadSession === true;
    if (!canResume && !canLoad) return false;
    try {
      let answer: { configOptions?: unknown } | null;
      if (canResume) answer = await call(entry, "session/resume", params);
      else {
        chat.profile.beforeLoad?.(sessionId);
        answer = await call(entry, "session/load", params);
      }
      entry.reported = answer?.configOptions;
    } catch (err) {
      if (err instanceof AcpError) return false;
      throw err;
    }
    entry.sessionId = sessionId;
    return true;
  }

  // The agent's strictest mode, so it asks desk before writes and commands.
  async function setAskingMode(entry: Live): Promise<void> {
    const mode = entry.profile.askingMode;
    if (!mode) return;
    const { sessionId } = entry;
    try {
      if (mode.configId) await call(entry, "session/set_config_option", { sessionId, configId: mode.configId, value: mode.modeId });
      else await call(entry, "session/set_mode", { sessionId, modeId: mode.modeId });
    } catch (err) {
      if (!(err instanceof AcpError)) throw err;
      throw new AgentFailed(`${entry.profile.name} wouldn't switch to its asking mode: ${err.message.slice(0, 500)}`);
    }
  }

  // What the agent says it offers now, from a session's answer or a config_option_update.
  function adopt(entry: Live, configOptions: unknown): void {
    entry.options = readAgentOptions(configOptions);
    for (const option of entry.options) entry.applied.set(option.id, option.current);
  }

  // The owner's picks the agent doesn't have yet. The model goes first, since
  // it decides which other options exist; a pick the agent no longer offers,
  // such as an effort for a model without one, is left for when it does.
  async function applyPicks(entry: Live, picks: Record<string, string>): Promise<void> {
    const { sessionId } = entry;
    const isModel = (configId: string) => entry.options?.find((option) => option.id === configId)?.category === "model";
    const ordered = Object.entries(picks).sort(([a], [b]) => Number(isModel(b)) - Number(isModel(a)));
    for (const [configId, value] of ordered) {
      const option = entry.options?.find((each) => each.id === configId);
      const isOffered = entry.options === undefined || option?.values.some((each) => each.value === value) === true;
      if (!isOffered || entry.applied.get(configId) === value) continue;
      let answer: { configOptions?: unknown } | null;
      try {
        answer = await call(entry, "session/set_config_option", { sessionId, configId, value });
      } catch (err) {
        if (!(err instanceof AcpError)) throw err;
        throw new AgentFailed(`${entry.profile.name} wouldn't switch ${configId} to ${value}: ${err.message.slice(0, 500)}. Pick another in the composer.`);
      }
      entry.applied.set(configId, value);
      if (answer?.configOptions !== undefined) adopt(entry, answer.configOptions);
    }
  }

  // The owner's picks, sent at once to the chat's agent if it is running and
  // between turns, so a choice that comes with the model (effort) shows now.
  // Without a live agent they wait for the next turn.
  async function configure(thread: string, picks: Record<string, string>): Promise<AgentOption[] | undefined> {
    const entry = live.get(thread);
    if (!entry || entry.busy) return undefined;
    await applyPicks(entry, picks);
    return entry.options;
  }

  // On Stop: open permission requests are answered first, then the agent gets
  // `session/cancel` and the stop grace to end the prompt before it is killed.
  async function prompt(entry: Live, blocks: unknown[], handlers: TurnHandlers, signal?: AbortSignal) {
    if (signal?.aborted) return { stopReason: "cancelled" };
    let graceTimer: Timer | undefined;
    const onStop = () => {
      graceTimer = setTimeout(() => entry.agent.stop(), STOP_GRACE_MS);
      // The same abort answers each open request "cancelled" (askOwner), and
      // the cancel waits until those answers are written.
      const cancel = () => entry.agent.client.notify("session/cancel", { sessionId: entry.sessionId });
      void entry.agent.client.answered().then(cancel);
    };
    signal?.addEventListener("abort", onStop, { once: true });
    entry.turn = { handlers, signal };
    try {
      const answer = await call(entry, "session/prompt", { sessionId: entry.sessionId, prompt: blocks });
      if (typeof answer?.stopReason !== "string") throw new AgentFailed(`${entry.profile.name} ended the turn without a stop reason.`);
      return { stopReason: answer.stopReason };
    } catch (err) {
      const wasKilledOnStop = signal?.aborted && err instanceof AgentFailed;
      if (wasKilledOnStop) return { stopReason: "cancelled" };
      throw err;
    } finally {
      entry.turn = undefined;
      clearTimeout(graceTimer);
      signal?.removeEventListener("abort", onStop);
    }
  }

  function stop(thread: string): void {
    const entry = live.get(thread);
    if (!entry) return;
    clearTimeout(entry.idleTimer);
    entry.agent.stop();
    entry.desk?.stop();
    live.delete(thread);
    wakeWaiters();
  }

  // Room for one more process: the idle one used longest ago is stopped. If
  // every live one is mid-turn, wait until one ends, or until Stop. The start
  // follows the last check with no await between, so two waiters woken
  // together can't both take the one free place.
  async function startWhenRoom(chat: ChatOnAgent, waiting: Waiting): Promise<Live> {
    while (live.size >= maxLive) {
      const idle = [...live].filter(([, entry]) => !entry.busy).sort(([, a], [, b]) => a.lastUse - b.lastUse);
      if (idle.length > 0) {
        stop(idle[0]![0]);
        continue;
      }
      waiting.onWaiting?.(`Waiting: ${live.size} agent ${live.size === 1 ? "chat is" : "chats are"} running`);
      await roomOrStop(waiting.signal);
    }
    return start(chat);
  }

  function roomOrStop(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const onStop = () => {
        waiters.delete(wake);
        reject(new DOMException("Stopped while waiting for an agent", "AbortError"));
      };
      const wake = () => {
        waiters.delete(wake);
        signal?.removeEventListener("abort", onStop);
        resolve();
      };
      if (signal?.aborted) return onStop();
      waiters.add(wake);
      signal?.addEventListener("abort", onStop, { once: true });
    });
  }

  function wakeWaiters(): void {
    for (const wake of waiters) wake();
  }

  // A turn on the chat's agent, with its process started and its session opened when needed.
  async function run<T>(chat: ChatOnAgent, turn: (session: AgentSession) => Promise<T>, waiting: Waiting = {}): Promise<T> {
    const current = live.get(chat.thread);
    const isSameAgent = current?.profile.id === chat.profile.id && current.workspace === chat.workspace;
    // An agent started with the sandbox off must not keep running once it is back on, nor the other way.
    const isSameSandbox = current?.agent.unsandboxed === (unsandboxedBy() !== undefined);
    // The owner's switch for desk's tools holds from the next message, as the agent's own switch does.
    const hasSameTools = current?.deskTools === toolNames(chat);
    if (current && isSameAgent && isSameSandbox && hasSameTools) return use(chat, current, { isNew: false }, turn);
    stop(chat.thread);
    const entry = await startWhenRoom(chat, waiting);
    const opened = await openUnlessStopped(entry, chat, waiting.signal).catch((err) => {
      stop(chat.thread);
      throw err;
    });
    return use(chat, entry, opened, turn);
  }

  // Stop while the agent starts kills it, so one that never answers can't hold
  // the turn, and the turn ends stopped rather than failed.
  async function openUnlessStopped(entry: Live, chat: ChatOnAgent, signal?: AbortSignal): Promise<Opened> {
    const onStop = () => entry.agent.stop();
    signal?.addEventListener("abort", onStop, { once: true });
    if (signal?.aborted) onStop();
    try {
      return await open(entry, chat);
    } catch (err) {
      if (signal?.aborted) throw new DOMException("Stopped while the agent was starting", "AbortError");
      throw err;
    } finally {
      signal?.removeEventListener("abort", onStop);
    }
  }

  async function use<T>(chat: ChatOnAgent, entry: Live, opened: Opened, turn: (session: AgentSession) => Promise<T>): Promise<T> {
    const { thread } = chat;
    entry.busy = true;
    clearTimeout(entry.idleTimer);
    try {
      return await turn(sessionOf(entry, opened, chat.picks ?? {}));
    } finally {
      entry.busy = false;
      entry.lastUse = ++uses;
      wakeWaiters();
      if (live.get(thread) === entry) {
        entry.idleTimer = setTimeout(() => stop(thread), idleMs);
        entry.idleTimer.unref();
      }
    }
  }

  // The picks go first, so a session the caller has recorded is kept even if the agent refuses one.
  function sessionOf(entry: Live, opened: Opened, picks: Record<string, string>): AgentSession {
    const promptHere = async (blocks: unknown[], handlers: TurnHandlers, signal?: AbortSignal) => {
      await applyPicks(entry, picks);
      return prompt(entry, blocks, handlers, signal);
    };
    return { sessionId: entry.sessionId, ...opened, options: () => entry.options, prompt: promptHere };
  }

  function stopAll(): void {
    for (const thread of [...live.keys()]) stop(thread);
  }

  return { run, configure, stopAll };
}

function isThisSession(entry: { sessionId: string }, params: unknown): boolean {
  return (params as { sessionId?: unknown } | undefined)?.sessionId === entry.sessionId;
}

function toolNames(chat: ChatOnAgent): string {
  return (chat.deskTools ?? []).map((tool) => tool.name).join(",");
}

function signedOut(profile: AgentProfile): string {
  return `${profile.name} isn't signed in. ${profile.signIn.replace(/\.$/, "")}, then send again.`;
}
