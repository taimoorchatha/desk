// The owner's side of a tool call: whether it may run, waiting for the owner
// when the rules say to ask, and taking the owner's answer. Every write goes
// through the reply loop's single writer, which it is given.
import type Anthropic from "@anthropic-ai/sdk";
import type { Database } from "bun:sqlite";
import { alwaysRule, check, type PeerMode, threadRules } from "../permissions/rules.ts";
import { eventsOfTypes } from "../store/events.ts";
import type { AppendInput, EventData, OwnerAsk, PeerPending, PeerStart, PermissionDecision, PermissionRule, StoredEvent } from "../types.ts";

const DENIED_BY_OWNER = "The owner denied this.";
const DENIED_BY_RULE = "A permission rule refused this.";
// The only calls that run unasked while working for another chat.
const READS = new Set(["read_file", "list_files", "search", "skill", "list_chats", "read_message"]);

type Asked = EventData["perm.asked"];
type Answered = EventData["perm.answered"];
type Answer = Exclude<PermissionDecision, "cancelled">;
type CallLedger = { executionId: string; endedCalls: Set<string> };
type AskingReply = CallLedger & { stopped: boolean; controller: AbortController; peer?: PeerStart };

export type AskDeps = {
  db: Database;
  // The thread's events, from the reply loop's cache.
  eventsOf: (thread: string) => StoredEvent[];
  ownerRules?: () => PermissionRule[];
  peerMode?: (workspace: string) => PeerMode;
  append: (...inputs: AppendInput[]) => void;
  endCalls: (thread: string, reply: CallLedger, results: EventData["tool.ended"][]) => void;
};

// Who caused a call made while working for another chat's message.
function causedBy(events: StoredEvent[], peer: PeerStart): Asked["peer"] {
  const pending = events.find((event) => event.type === "peer.pending" && (event.data as PeerPending).message === peer.message);
  const { title, workspace, trusted } = (pending!.data as PeerPending).sender;
  return { sender: peer.sender, title, workspace, trusted };
}

export function createAsks(deps: AskDeps) {
  function workspaceOf(thread: string): string | undefined {
    const created = eventsOfTypes(deps.db, ["thread.created"], thread)[0];
    return (created?.data as EventData["thread.created"] | undefined)?.workspace;
  }

  // Asks waiting for the owner, by askId: each resolves its call's wait.
  const waiting = new Map<string, (decision: PermissionDecision) => void>();

  // Resolves with the owner's answer, or "cancelled" once Stop fires; the stop
  // path then records the cancellation along with the aborted call.
  function waitForAnswer(askId: string, signal: AbortSignal): Promise<PermissionDecision> {
    return new Promise((resolve) => {
      function onAbort() {
        waiting.delete(askId);
        resolve("cancelled");
      }
      signal.addEventListener("abort", onAbort, { once: true });
      waiting.set(askId, (decision) => {
        signal.removeEventListener("abort", onAbort);
        waiting.delete(askId);
        resolve(decision);
      });
    });
  }

  // True when the call may run, after asking the owner if the rules say so. A
  // refused call is ended here; one whose ask Stop cancelled is left to the
  // stop path, which ends it.
  // Working for another chat's message borrows nothing (peer mode): the
  // thread's own "always" rules don't apply, a deny still denies, and any
  // other call that isn't a read asks, once, saying which chat caused it.
  async function mayRun(thread: string, reply: AskingReply, call: Anthropic.ToolUseBlock, workspace: string): Promise<boolean> {
    const { executionId } = reply;
    const events = deps.eventsOf(thread);
    const caused = reply.peer ? causedBy(events, reply.peer) : undefined;
    // The owner's "use the chat's own rules": a message from this workspace
    // acts as if the owner had asked. One from another workspace never does,
    // nor does a relay of a request that began in another workspace.
    const originWorkspace = reply.peer ? workspaceOf(reply.peer.originThread) : undefined;
    const isFromHere = caused?.workspace === workspace && originWorkspace === workspace;
    const isOwnRules = isFromHere && deps.peerMode?.(workspace) === "own_rules";
    const peer = isOwnRules ? undefined : caused;
    const rules = { owner: deps.ownerRules?.() ?? [], thread: peer ? [] : threadRules(events) };
    const verdict = check(rules.owner, rules.thread, call.name, call.input, workspace);
    const { summary, asks } = verdict;
    const asksForPeer = peer !== undefined && verdict.effect === "allow" && !READS.has(call.name);
    const effect = asksForPeer ? "ask" : verdict.effect;
    if (effect === "allow") return true;
    const refuse = (output: string) => deps.endCalls(thread, reply, [{ executionId, callId: call.id, status: "error", output, ms: 0 }]);
    if (effect === "deny") {
      refuse(DENIED_BY_RULE);
      return false;
    }
    if (reply.stopped) return false;

    let reason = asks.includes("network") ? "The command asks for network access." : `No rule allows ${call.name} here.`;
    if (asksForPeer) reason = `A message from another chat caused this ${call.name}.`;
    const decision = await askOwner(thread, reply, call, { tool: call.name, reason, summary, asks }, peer);
    if (decision === "deny") refuse(DENIED_BY_OWNER);
    return decision === "allow_once" || decision === "allow_always";
  }

  // Asks the owner about a call and waits. In peer mode the ask names the
  // chat that caused it and can only be allowed once.
  async function askOwner(thread: string, reply: AskingReply, call: Anthropic.ToolUseBlock, request: OwnerAsk & { asks?: string[] }, peer: Asked["peer"]) {
    const askId = crypto.randomUUID();
    const owner = waitForAnswer(askId, reply.controller.signal);
    const data: Asked = { executionId: reply.executionId, callId: call.id, askId, asks: [], ...request };
    if (peer) {
      data.peer = peer;
      data.once = true;
    }
    deps.append({ thread, type: "perm.asked", data });
    return owner;
  }

  // A tool's own ask; a refusal is the tool's to report.
  async function askForTool(thread: string, reply: AskingReply, call: Anthropic.ToolUseBlock, request: OwnerAsk): Promise<boolean> {
    if (reply.stopped) return false;
    const peer = reply.peer ? causedBy(deps.eventsOf(thread), reply.peer) : undefined;
    const decision = await askOwner(thread, reply, call, request, peer);
    return decision === "allow_once" || decision === "allow_always";
  }

  // The owner's answer to an ask: "unknown" when this thread never asked it,
  // "closed" when it is already answered or its call has ended, "once" for
  // "always" on an ask that can only be allowed once.
  function answer(thread: string, askId: string, decision: Answer): "answered" | "unknown" | "closed" | "once" {
    const events = deps.eventsOf(thread);
    const asked = events.find((event) => event.type === "perm.asked" && (event.data as Asked).askId === askId);
    if (!asked) return "unknown";
    const { callId, tool, asks, once, pairs } = asked.data as Asked;
    if (once && decision === "allow_always") return "once";
    const isAnswered = events.some((event) => event.type === "perm.answered" && (event.data as Answered).askId === askId);
    const hasEnded = events.some((event) => event.type === "tool.ended" && (event.data as EventData["tool.ended"]).callId === callId);
    const resolve = waiting.get(askId);
    if (isAnswered || hasEnded || !resolve) return "closed";

    const writes: AppendInput[] = [{ thread, type: "perm.answered", data: { askId, decision } }];
    if (decision === "allow_always") {
      for (const resource of asks) writes.push({ thread, type: "perm.rule", data: { rule: alwaysRule({ tool, resource }) } });
      // Never a rule: no wildcard or thread rule can stand in for a pair.
      for (const pair of pairs ?? []) writes.push({ thread: pair.sender, type: "peer.paired", data: { target: pair.target } });
    }
    deps.append(...writes);
    resolve(decision);
    return "answered";
  }

  // Answers every waiting ask "cancelled", as Stop does, so a drain neither
  // waits on the owner nor lets an answer start a call once it has begun. The
  // drain's release records the cancellation with the call it skipped.
  function cancelWaiting() {
    for (const resolve of [...waiting.values()]) resolve("cancelled");
  }

  return { mayRun, askForTool, answer, cancelWaiting };
}
