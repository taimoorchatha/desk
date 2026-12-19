// One live agent process per chat (docs/spec/acp.md, decision 7). A chat's
// first turn starts its program and opens its session. Later turns reuse the
// process until the chat moves folder or the process exits.
import packageJson from "../../package.json";
import { AcpError } from "./acp/client.ts";
import { type AgentProcess, startAgentProcess } from "./process.ts";
import type { AgentProfile, Found } from "./profile.ts";

const PROTOCOL_VERSION = 1;
const SIGNED_OUT = -32000;

// The turn can't go on, and the message says why in the owner's words.
export class AgentFailed extends Error {}

export type ChatOnAgent = {
  thread: string;
  workspace: string;
  profile: AgentProfile;
  found: Found;
};

export type AgentSession = {
  sessionId: string;
  isNew: boolean; // the caller records it as an agent.session event
};

type Live = { agent: AgentProcess; profile: AgentProfile; workspace: string; sessionId: string };

export function createAgentSessions() {
  const live = new Map<string, Live>();

  function start(chat: ChatOnAgent): Live {
    let agent: AgentProcess;
    try {
      agent = startAgentProcess(chat.profile, chat.found, chat, {});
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
  async function open(entry: Live, chat: ChatOnAgent): Promise<AgentSession> {
    const name = chat.profile.name;
    const clientCapabilities = { fs: { readTextFile: false, writeTextFile: false }, terminal: false };
    const clientInfo = { name: "desk", version: packageJson.version };
    const init = await call(entry, "initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities, clientInfo });
    if (init?.protocolVersion !== PROTOCOL_VERSION) {
      throw new AgentFailed(`${name} speaks ACP version ${init?.protocolVersion}, and desk speaks version ${PROTOCOL_VERSION}.`);
    }
    await checkSignedIn(entry);
    const created = await call(entry, "session/new", { cwd: chat.workspace, mcpServers: [] });
    if (typeof created?.sessionId !== "string") throw new AgentFailed(`${name} gave no session id.`);
    entry.sessionId = created.sessionId;
    return { sessionId: entry.sessionId, isNew: true };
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

  function stop(thread: string): void {
    live.get(thread)?.agent.stop();
    live.delete(thread);
  }

  // A turn on the chat's agent, with its process started and its session opened when needed.
  async function run<T>(chat: ChatOnAgent, turn: (session: AgentSession) => Promise<T>): Promise<T> {
    const current = live.get(chat.thread);
    const isReusable = current?.profile.id === chat.profile.id && current.workspace === chat.workspace;
    if (current && isReusable) return turn({ sessionId: current.sessionId, isNew: false });
    stop(chat.thread);
    const entry = start(chat);
    const opened = await open(entry, chat).catch((err) => {
      stop(chat.thread);
      throw err;
    });
    return turn(opened);
  }

  function stopAll(): void {
    for (const thread of [...live.keys()]) stop(thread);
  }

  return { run, stopAll };
}

function signedOut(profile: AgentProfile): string {
  return `${profile.name} isn't signed in. ${profile.signIn.replace(/\.$/, "")}, then send again.`;
}
