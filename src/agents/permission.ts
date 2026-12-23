// An agent's `session/request_permission`, answered by desk's own rules and
// cards (docs/spec/acp.md, decision 4). A call desk is sure about is checked
// as one of its own tools, through the same asks.mayRun as a model's call;
// any other is asked about directly, once only. The answer goes back as the
// agent's allow_once or reject_once option: "always" lives in desk's rules.
import { relative, resolve } from "node:path";
import type { createAsks } from "../loop/asks.ts";
import { isInside, realish } from "../tools/paths.ts";
import type { EventData, PeerStart } from "../types.ts";
import { AcpError } from "./acp/client.ts";
import type { AgentProfile } from "./profile.ts";

const INVALID_PARAMS = -32602;
const DENIED_BY_OWNER = "The owner denied this.";
const DENIED_BY_RULE = "A permission rule refused this.";
const MAX_TITLE = 500;
const MAX_SUMMARY = 2000;

export type PermissionOption = { optionId: string; kind: string };
export type PermissionAnswer = { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } };
// The request's tool call, as the agent sent it: any field may be missing.
export type RequestedCall = { toolCallId: string; title?: string; kind?: string; rawInput?: unknown; locations?: string[] };

// What desk knows of the call once the request is merged with its tool_call.
// callId is desk's id for it, name is desk's `<agent>:<kind>`.
export type AgentCall = { callId: string; name: string; title: string; rawKind: string; input: unknown; locations: string[] };

type AskingReply = { executionId: string; endedCalls: Set<string>; stopped: boolean; controller: AbortController; peer?: PeerStart };
export type PermissionDeps = {
  asks: Pick<ReturnType<typeof createAsks>, "mayRun" | "askForTool" | "unmappedUnderYolo">;
  endCalls: (thread: string, reply: { executionId: string; endedCalls: Set<string> }, results: EventData["tool.ended"][]) => void;
  // A drain cancels the owner's open cards, as Stop does.
  isDraining: () => boolean;
};
// trustTools: the owner's switch to let the agent run its tools without asking.
export type AgentChatRef = { thread: string; workspace: string; profile: AgentProfile; trustTools?: boolean };

const CANCELLED: PermissionAnswer = { outcome: { outcome: "cancelled" } };
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

// A request without a tool call or options gets -32602 and shows nothing.
export function readPermissionRequest(params: unknown): { call: RequestedCall; options: PermissionOption[] } {
  const toolCall = isObject(params) ? params.toolCall : undefined;
  const rawOptions = isObject(params) ? params.options : undefined;
  const toolCallId = isObject(toolCall) ? textOf(toolCall.toolCallId) : undefined;
  const options = Array.isArray(rawOptions) ? rawOptions.filter(isOption) : [];
  if (!isObject(toolCall) || !toolCallId || options.length === 0) throw new AcpError(INVALID_PARAMS, "A permission request needs a toolCall and options");
  const call: RequestedCall = { toolCallId };
  if (textOf(toolCall.title)) call.title = (toolCall.title as string).slice(0, MAX_TITLE);
  if (textOf(toolCall.kind)) call.kind = toolCall.kind as string;
  if (toolCall.rawInput !== undefined) call.rawInput = toolCall.rawInput;
  if (Array.isArray(toolCall.locations)) call.locations = toolCall.locations.flatMap((place) => (isObject(place) && textOf(place.path) ? [place.path as string] : []));
  return { call, options };
}

function isOption(value: unknown): value is PermissionOption {
  return isObject(value) && typeof value.optionId === "string" && typeof value.kind === "string";
}

// The option for desk's answer, found by kind, never by name. desk never
// picks an "always" option; with no "once" option of the kind it wants, the
// request is cancelled.
export function chooseOption(options: PermissionOption[], allowed: boolean): PermissionAnswer {
  const wanted = allowed ? "allow_once" : "reject_once";
  const option = options.find((each) => each.kind === wanted);
  return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : CANCELLED;
}

// The call as one of desk's own tools, when desk is sure what it does:
// undefined means it is asked about directly.
export function checkedAs(profile: AgentProfile, call: AgentCall, workspace: string): { name: string; input: unknown } | undefined {
  if (call.rawKind === "execute") {
    const command = profile.commandOf(call.input);
    // An agent's commands always have the network (decision 5), so desk says so.
    return command ? { name: "run_command", input: { command, network: true } } : undefined;
  }
  const path = onlyPathInside(call.locations, workspace);
  if (path === undefined) return undefined;
  if (["edit", "delete", "move"].includes(call.rawKind)) return { name: "edit_file", input: { path } };
  if (["read", "search"].includes(call.rawKind)) return { name: "read_file", input: { path } };
  return undefined;
}

// The one location's path relative to the chat's folder, through any links,
// or undefined when there are none, several, or it lies outside.
function onlyPathInside(locations: string[], workspace: string): string | undefined {
  if (locations.length !== 1) return undefined;
  let real: string;
  try {
    real = realish(resolve(workspace, locations[0]!));
  } catch {
    return undefined; // a link loop
  }
  return isInside(workspace, real) ? relative(workspace, real) || "." : undefined;
}

// The card shows the agent's title, then where and with what the call acts:
// the title is the agent's own words, and the owner approves the call, not
// the words (decision 4). The card shows the summary as plain text.
function directSummary(call: AgentCall): string {
  const lines = [call.title, ...call.locations];
  if (call.input !== undefined) lines.push(JSON.stringify(call.input, null, 2));
  return lines.join("\n").slice(0, MAX_SUMMARY);
}

// Asks desk's rules, and the owner when they say to, then picks the agent's
// option. A deny ends the call at once; the agent's later `failed` update for
// it is then dropped, since each call's result is written once.
export async function answerPermission(deps: PermissionDeps, chat: AgentChatRef, reply: AskingReply, call: AgentCall, options: PermissionOption[]): Promise<PermissionAnswer> {
  const { thread, workspace, profile } = chat;
  const end = (output: string) => deps.endCalls(thread, reply, [{ executionId: reply.executionId, callId: call.callId, status: "error", output, ms: 0 }]);
  if (reply.endedCalls.has(call.callId)) return chooseOption(options, false);
  const canAllowOnce = options.some((option) => option.kind === "allow_once");
  if (!canAllowOnce) {
    end(`${profile.name} offered only 'always', which desk doesn't give.`);
    return chooseOption(options, false);
  }
  // The owner's own choice, in Settings: no rule, card or risk check. The
  // call still shows in the chat, runs in the sandbox, and the turn's
  // checkpoint undoes its edits.
  if (chat.trustTools) return chooseOption(options, true);
  const mapped = checkedAs(profile, call, workspace);
  let allowed: boolean;
  if (mapped) allowed = await deps.asks.mayRun(thread, reply, { id: call.callId, ...mapped }, workspace, { unrewindable: false }, reply.controller.signal);
  else {
    const summary = directSummary(call);
    // checkedAs maps every command it can read, so this one it couldn't.
    const isCommand = call.rawKind === "execute";
    const underYolo = deps.asks.unmappedUnderYolo(thread, reply, workspace, call.name, summary, isCommand);
    if (underYolo === "deny") {
      end(DENIED_BY_RULE);
      return chooseOption(options, false);
    }
    const reason = `${profile.name} asks before this, and desk can't tell what it does, so it asks every time.`;
    const request = { tool: call.name, reason, summary, once: true };
    allowed = underYolo === "allow" || (await deps.asks.askForTool(thread, reply, { id: call.callId, name: call.name, input: call.input }, request, reply.controller.signal));
  }
  if (allowed) return chooseOption(options, true);
  // Stop and a drain cancel the card; the stop path ends the call.
  const isCancelled = reply.stopped || deps.isDraining();
  if (isCancelled) return CANCELLED;
  // mayRun ends a call it refused; a direct ask leaves that to its caller.
  end(DENIED_BY_OWNER);
  return chooseOption(options, false);
}
