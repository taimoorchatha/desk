// desk's own chat tools for a chat on an agent (docs/spec/acp.md, decision
// 12). The agent calls them through desk's MCP server for its session
// (desk-mcp.ts), and each call runs here as a call of the chat's own turn:
// in its timeline, through desk's call path with the owner's rules and
// cards, and with the chats seam a desk chat's calls get. So it acts as that
// chat, within that chat's limits, and never as the owner.
import type { ToolCall } from "../llm/content.ts";
import { type createCalls, describe } from "../loop/calls.ts";
import type { PeerChain } from "../peers/seam.ts";
import { builtinTools } from "../tools/registry.ts";
import type { AppendInput, EventData, PeerStart, StoredEvent, ThreadsSeam, ToolCtx, ToolDef } from "../types.ts";
import { type McpCallResult, type McpTool, textResult } from "./desk-mcp.ts";

// The tools about chats, the owner's notes and what the chat needs from the
// owner; the agent has its own for files and commands. ask_chat and
// read_message are left out: an agent chat can't take another chat's
// messages, so an answer could never reach it.
const CHAT_TOOLS = new Set(["start_chat", "read_chat", "list_chats", "send_to_chat", "recall", "remember", "forget", "needs_you"]);

type Calls = ReturnType<typeof createCalls>;

// What reply.ts gives a desk chat's tool calls, for an agent chat's.
export type ChatToolDeps = {
  runCall: Calls["runCall"];
  threadsFor: (chain: PeerChain) => ThreadsSeam;
  log: NonNullable<ToolCtx["log"]>;
};

type DeskCallDeps = {
  chatTools: ChatToolDeps;
  asks: Parameters<Calls["runCall"]>[0];
  append: (...inputs: AppendInput[]) => void;
  eventsOf: (thread: string) => StoredEvent[];
  isDraining: () => boolean;
};

type TurnReply = { executionId: string; endedCalls: Set<string>; stopped: boolean; controller: AbortController; peer?: PeerStart };
type DeskTurn = { thread: string; reply: TurnReply; workspace: string; defs: ToolDef[]; writeText(): void };

// Only what the chat pinned when it was made, so a tool the owner had turned off stays off.
export function deskToolsOf(created: EventData["thread.created"]): ToolDef[] {
  const pinned = new Set((created.tools ?? []).map((tool) => tool.name));
  return builtinTools.filter((def) => CHAT_TOOLS.has(def.name) && pinned.has(def.name));
}

// start_chat's own words (src/children/tools.ts) say its chats take this
// chat's model and provider, which an agent chat doesn't have: its chats
// start where a new chat from the owner would (src/children/create.ts).
const AGENT_START_CHAT =
  "Start a new chat under this one for a separate task, run by one of desk's models. It sees only the task you " +
  "write, so put the whole brief in it, or set carry to also give it this conversation as text. It runs on its " +
  "own, with desk's tools and never looser permissions, in this chat's folder unless you name another, and on " +
  "the owner's default model for new chats unless you name one; a folder outside this chat's asks the owner. " +
  "Returns the new chat's id at once; read its reply later with read_chat, or set wait to get the reply as this " +
  "call's result. With chat, gives an idle chat this one started its next task instead. The owner can open the " +
  "chat and join in.";

export function mcpToolOf(def: ToolDef): McpTool {
  if (def.name !== "start_chat") return { name: def.name, description: def.description, inputSchema: def.inputSchema };
  const { properties } = def.inputSchema as { properties: Record<string, object> };
  const fields = {
    ...properties,
    model: { ...properties.model, description: "The owner's default model for new chats if absent" },
    provider: { ...properties.provider, description: "The provider that lists the model if absent" },
    effort: { ...properties.effort, description: "The owner's default effort for new chats if absent" },
  };
  return { name: def.name, description: AGENT_START_CHAT, inputSchema: { ...def.inputSchema, properties: fields } };
}

// The agent's calls of one turn. close() ends the turn for them: a call still
// running is told to stop, and none starts after it.
export function startDeskCalls(deps: DeskCallDeps, turn: DeskTurn) {
  const { thread, reply, workspace, defs } = turn;
  const { executionId } = reply;
  const over = new AbortController();
  const running = new Set<string>();
  let count = 0;
  // An execution the owner started is its own origin, as reply.ts says for a desk chat's.
  const chain = reply.peer ?? { origin: executionId, originThread: thread, hops: 0 };
  const threads = deps.chatTools.threadsFor({ thread, origin: chain.origin, originThread: chain.originThread, hops: chain.hops, originWorkspace: reply.peer?.originWorkspace });

  async function call(name: string, input: unknown): Promise<McpCallResult> {
    if (over.signal.aborted || reply.stopped) return textResult("This chat's turn has ended, so desk ran nothing.", true);
    if (deps.isDraining()) return textResult("desk is restarting, so it ran nothing. Try again after the restart.", true);
    // Never one of the agent's own ids, which are `${executionId}:${toolCallId}`.
    const toolCall: ToolCall = { id: `${executionId}/desk-${++count}`, name, input };
    turn.writeText();
    deps.append({ thread, type: "tool.started", data: { executionId, callId: toolCall.id, name, input, ...describe(toolCall, defs) } });
    running.add(toolCall.id);
    const signal = AbortSignal.any([reply.controller.signal, over.signal]);
    const ctx: ToolCtx = { workspace, thread, signal, seen: new Map(), threads, peer: reply.peer, log: deps.chatTools.log };
    try {
      await deps.chatTools.runCall(deps.asks, thread, reply, toolCall, defs, ctx, { unrewindable: false });
    } finally {
      running.delete(toolCall.id);
    }
    // The log is the truth: the result is whichever writer ended the call first.
    const isThisEnd = (event: StoredEvent) => event.type === "tool.ended" && (event.data as EventData["tool.ended"]).callId === toolCall.id;
    const ended = deps.eventsOf(thread).findLast(isThisEnd)?.data as EventData["tool.ended"] | undefined;
    if (!ended) return textResult("Stopped before it ran.", true);
    return textResult(ended.output, ended.status !== "completed");
  }

  function close(): void {
    over.abort();
  }

  // The calls still running with no result yet, which the turn's end closes.
  function unfinished(): string[] {
    return [...running].filter((callId) => !reply.endedCalls.has(callId));
  }

  return { call, close, unfinished };
}
