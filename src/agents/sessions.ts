// One live agent process per chat (docs/spec/acp.md, decision 7). A chat's
// first turn starts its program and opens its session. Later turns reuse the
// process until the chat moves folder or the process exits.
import packageJson from "../../package.json";
import { AcpError } from "./acp/client.ts";
import { type AgentProcess, startAgentProcess } from "./process.ts";
import type { AgentProfile, Found } from "./profile.ts";

const PROTOCOL_VERSION = 1;
const SIGNED_OUT = -32000;
const STOP_GRACE_MS = 3000;
const CANCELLED = { outcome: { outcome: "cancelled" } };

// The turn can't go on, and the message says why in the owner's words.
export class AgentFailed extends Error {}

export type ChatOnAgent = {
  thread: string;
  workspace: string;
  profile: AgentProfile;
  found: Found;
  saved?: { sessionId: string }; // from the chat's newest agent.session
  hadTurns: boolean;
};

export type TurnHandlers = {
  onUpdate(update: unknown): void;
  onPermission(params: unknown): Promise<unknown>;
};

export type AgentSession = {
  sessionId: string;
  isNew: boolean; // the caller records it as an agent.session event
  note?: string; // the caller shows it in the chat
  prompt(blocks: unknown[], handlers: TurnHandlers, signal?: AbortSignal): Promise<{ stopReason: string }>;
};

type Turn = { handlers: TurnHandlers; signal?: AbortSignal };
type Live = { agent: AgentProcess; profile: AgentProfile; workspace: string; sessionId: string; turn?: Turn };
type Capabilities = { loadSession?: unknown; sessionCapabilities?: { resume?: unknown } };

export function createAgentSessions() {
  const live = new Map<string, Live>();

  function start(chat: ChatOnAgent): Live {
    let agent: AgentProcess;
    try {
      agent = startAgentProcess(chat.profile, chat.found, chat, {
        requests: { "session/request_permission": (params) => askOwner(entry, params) },
        onNotification: (method, params) => {
          const isOurs = method === "session/update" && isThisSession(entry, params);
          if (isOurs) entry.turn?.handlers.onUpdate((params as { update?: unknown }).update);
        },
      });
    } catch (err) {
      throw new AgentFailed(`${chat.profile.name} couldn't start: ${(err as Error).message}`);
    }
    const entry: Live = { agent, profile: chat.profile, workspace: chat.workspace, sessionId: "" };
    live.set(chat.thread, entry);
    void agent.exited.then(() => {
      if (live.get(chat.thread) === entry) live.delete(chat.thread);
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
  async function open(entry: Live, chat: ChatOnAgent): Promise<{ isNew: boolean; note?: string }> {
    const name = chat.profile.name;
    const clientCapabilities = { fs: { readTextFile: false, writeTextFile: false }, terminal: false };
    const clientInfo = { name: "desk", version: packageJson.version };
    const init = await call(entry, "initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities, clientInfo });
    if (init?.protocolVersion !== PROTOCOL_VERSION) {
      throw new AgentFailed(`${name} speaks ACP version ${init?.protocolVersion}, and desk speaks version ${PROTOCOL_VERSION}.`);
    }
    await checkSignedIn(entry);
    const isReopened = await reopen(entry, chat, init.agentCapabilities ?? {});
    if (!isReopened) {
      const created = await call(entry, "session/new", { cwd: chat.workspace, mcpServers: [] });
      if (typeof created?.sessionId !== "string") throw new AgentFailed(`${name} gave no session id.`);
      entry.sessionId = created.sessionId;
    }
    await setAskingMode(entry);
    if (isReopened) return { isNew: false };
    const note = chat.hadTurns ? `${name} started a new session, so it doesn't remember this chat's earlier turns.` : undefined;
    return { isNew: true, note };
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

  // Resume replays nothing. A load's replay arrives before any turn listens, so it is dropped.
  async function reopen(entry: Live, chat: ChatOnAgent, capabilities: Capabilities): Promise<boolean> {
    if (!chat.saved) return false;
    const { sessionId } = chat.saved;
    const params = { sessionId, cwd: chat.workspace, mcpServers: [] };
    const canResume = Boolean(capabilities.sessionCapabilities?.resume);
    const canLoad = capabilities.loadSession === true;
    if (!canResume && !canLoad) return false;
    try {
      if (canResume) await call(entry, "session/resume", params);
      else {
        chat.profile.beforeLoad?.(sessionId);
        await call(entry, "session/load", params);
      }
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

  // On Stop: open permission requests are answered first, then the agent gets
  // `session/cancel` and the stop grace to end the prompt before it is killed.
  async function prompt(entry: Live, blocks: unknown[], handlers: TurnHandlers, signal?: AbortSignal) {
    if (signal?.aborted) return { stopReason: "cancelled" };
    let graceTimer: Timer | undefined;
    const onStop = () => {
      // A timer, not a microtask, so the permission answers above are written first.
      setTimeout(() => entry.agent.client.notify("session/cancel", { sessionId: entry.sessionId }), 0);
      graceTimer = setTimeout(() => entry.agent.stop(), STOP_GRACE_MS);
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
    live.get(thread)?.agent.stop();
    live.delete(thread);
  }

  // A turn on the chat's agent, with its process started and its session opened when needed.
  async function run<T>(chat: ChatOnAgent, turn: (session: AgentSession) => Promise<T>): Promise<T> {
    const current = live.get(chat.thread);
    const isReusable = current?.profile.id === chat.profile.id && current.workspace === chat.workspace;
    if (current && isReusable) return turn(sessionOf(current, { isNew: false }));
    stop(chat.thread);
    const entry = start(chat);
    const opened = await open(entry, chat).catch((err) => {
      stop(chat.thread);
      throw err;
    });
    return turn(sessionOf(entry, opened));
  }

  function sessionOf(entry: Live, opened: { isNew: boolean; note?: string }): AgentSession {
    const promptHere = (blocks: unknown[], handlers: TurnHandlers, signal?: AbortSignal) => prompt(entry, blocks, handlers, signal);
    return { sessionId: entry.sessionId, ...opened, prompt: promptHere };
  }

  function stopAll(): void {
    for (const thread of [...live.keys()]) stop(thread);
  }

  return { run, stopAll };
}

function isThisSession(entry: { sessionId: string }, params: unknown): boolean {
  return (params as { sessionId?: unknown } | undefined)?.sessionId === entry.sessionId;
}

function signedOut(profile: AgentProfile): string {
  return `${profile.name} isn't signed in. ${profile.signIn.replace(/\.$/, "")}, then send again.`;
}
