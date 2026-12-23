// The owner's side of a tool call: whether it may run, waiting for the owner
// when the rules say to ask, and taking the owner's answer. Every write goes
// through the reply loop's single writer, which it is given.
import type { Database } from "bun:sqlite";
import { effectAbove, inheritedRules } from "../children/rules.ts";
import type { ToolCall } from "../llm/content.ts";
import { alwaysRule, check, decide, devCheckoutProblem, type PeerMode, threadRules, type Yolo, YOLO_DEFAULTS, type YoloSetting } from "../permissions/rules.ts";
import { sandboxStatus } from "../sandbox/index.ts";
import { eventsOfTypes, threadMode } from "../store/events.ts";
import type { AppendInput, EventData, OwnerAsk, PeerPending, PeerStart, PermissionDecision, PermissionRule, StoredEvent } from "../types.ts";
import { sinceWorkspaceChange } from "../workspace/current.ts";

const DENIED_BY_OWNER = "The owner denied this.";
const DENIED_BY_RULE = "A permission rule refused this.";
// The only calls that run unasked while working for another chat.
// read_chat reads only the chats this one started; recall, only the memories
// in this chat's scope (docs/spec/memory.md, decision 8).
const READS = new Set(["read_file", "list_files", "search", "skill", "list_chats", "read_message", "desk_help", "read_chat", "recall"]);
// Calls only the owner's own message may cause, never another chat's, under
// either peer-mode setting: a message can't send a chat elsewhere, nor make
// it start chats that work on its behalf.
const OWNER_ONLY = new Map([
  ["change_workspace", "Only the owner's own messages can move this chat to another folder."],
  ["start_chat", "Only the owner's own messages can start chats under this one."],
  // A memory steers every later chat in its scope, so another chat's message never saves or removes one.
  ["remember", "Only the owner's own messages can save or forget memories."],
  ["forget", "Only the owner's own messages can save or forget memories."],
]);
const ASKED_ABOVE = "The owner's rules ask about this path as seen from the folder of a chat above this one.";
const UNREWINDABLE = "desk couldn't snapshot the folder before this step, so it couldn't be rewound.";
const WANTS_NETWORK = "The command asks for network access.";
// Fixed, with no page in it: redaction blanks an ask's summary but not its
// reason, and the summary already shows the page.
const BROWSER_WANTS_NETWORK = "The browser needs the network to open this page.";

// What an ask for "network" is. A browser call that opens a web page needs the
// network the chat's commands ask for, so its card and its "Always" are the
// command's. Only the tools that open pages ask for it (opensPage in
// src/permissions/browser.ts): an upload or a download names paths, and one
// path may be called "network". A file: page named "network" is a path too:
// its summary is then "network", and a web page's summary is its origin.
function isNetworkAsk(tool: string, resource: string, summary: string): boolean {
  if (resource !== "network") return false;
  const opensPage = tool === "browser_navigate" || tool === "browser_tabs";
  return tool === "run_command" || (opensPage && summary !== "network");
}

type Asked = EventData["perm.asked"];
type Answered = EventData["perm.answered"];
type Answer = Exclude<PermissionDecision, "cancelled">;
type CallLedger = { executionId: string; endedCalls: Set<string> };
type AskingReply = CallLedger & { peer?: PeerStart };

export type AskDeps = {
  db: Database;
  // The thread's events, from the reply loop's cache.
  eventsOf: (thread: string) => StoredEvent[];
  ownerRules?: () => PermissionRule[];
  peerMode?: (workspace: string) => PeerMode;
  // The owner's yolo section, read per call so an edit applies at once.
  yoloSetting?: () => YoloSetting;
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
  // Where a chain began, for a message stored before chains pinned it: no
  // thread could move then, so it is the folder the origin was created in.
  function createdWorkspace(thread: string): string | undefined {
    const created = eventsOfTypes(deps.db, ["thread.created"], thread)[0];
    return (created?.data as EventData["thread.created"] | undefined)?.workspace;
  }

  // YOLO is the owner's consent for the owner's own work: never for work
  // another chat asked for, never without a sandbox, and not in desk's own
  // source while dev mode restarts on edits, unless the owner's
  // yolo.inDevCheckout allows it. The chat's mode is one row, read per call,
  // so turning YOLO off holds from the next call; a chat that isn't in YOLO
  // reads nothing more. Undefined means the chat asks as usual.
  function yoloFor(thread: string, reply: AskingReply, workspace: string, unrecorded: Yolo["unrecorded"]): Yolo | undefined {
    const { mode } = threadMode(deps.db, thread);
    const isOwnersWork = reply.peer === undefined;
    if (mode === "default" || !isOwnersWork) return undefined;
    const setting = deps.yoloSetting?.() ?? YOLO_DEFAULTS;
    const sandbox = sandboxStatus();
    const isSandboxed = "kind" in sandbox && sandbox.kind !== null;
    const isSafeFolder = devCheckoutProblem(workspace, setting.inDevCheckout) === undefined;
    const isUsable = setting.available && isSandboxed && isSafeFolder;
    return isUsable ? { mode, alwaysAsk: setting.alwaysAsk, riskCheck: setting.riskCheck, unrecorded } : undefined;
  }

  // Asks waiting for the owner, by askId: each resolves its call's wait.
  const waiting = new Map<string, (decision: PermissionDecision) => void>();

  // Resolves with the owner's answer, or "cancelled" once the call's signal
  // fires: Stop, or for an agent's call of desk's tools also the end of the
  // agent's turn, which doesn't wait for its calls. Whatever fired it records
  // the cancellation along with the aborted call.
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
  // refused call is ended here; one whose ask its signal cancelled is left to
  // whatever fired it, which ends it.
  // Working for another chat's message borrows nothing (peer mode): the
  // thread's own "always" rules don't apply, a deny still denies, and any
  // other call that isn't a read asks, once, saying which chat caused it.
  // `about.unrewindable` is set for a call that may change files in a step
  // whose snapshot failed. A normal chat runs it anyway, since its owner is
  // watching; under YOLO rewind is the undo, so there it asks. A call that
  // asks anyway, for the network or by the owner's own rule, says so too:
  // otherwise its card would get a change nothing can undo approved unseen.
  async function mayRun(thread: string, reply: AskingReply, call: ToolCall, workspace: string, about: { unrewindable: boolean; unrecorded?: () => Promise<Yolo["unrecorded"]> }, signal: AbortSignal): Promise<boolean> {
    const { executionId } = reply;
    const refuse = (output: string) => deps.endCalls(thread, reply, [{ executionId, callId: call.id, status: "error", output, ms: 0 }]);
    // Before the rules and before any ask, so no card can allow it.
    const ownerOnly = OWNER_ONLY.get(call.name);
    if (reply.peer !== undefined && ownerOnly) {
      refuse(ownerOnly);
      return false;
    }
    // What the step's snapshot doesn't keep, listed only under YOLO, which may
    // have been turned on mid-step. Listed before the rules and the mode are
    // read, so a change made while it lists still holds.
    const isYolo = yoloFor(thread, reply, workspace, undefined) !== undefined;
    const unrecorded = isYolo ? await about.unrecorded?.() : undefined;
    const events = deps.eventsOf(thread);
    const caused = reply.peer ? causedBy(events, reply.peer) : undefined;
    // The owner's "use the chat's own rules": a message from this workspace
    // acts as if the owner had asked. One from another workspace never does,
    // nor does a relay of a request that began in another workspace. Where it
    // began is pinned in the message: the origin chat may have moved since.
    const originWorkspace = reply.peer ? (reply.peer.originWorkspace ?? createdWorkspace(reply.peer.originThread)) : undefined;
    const isFromHere = caused?.workspace === workspace && originWorkspace === workspace;
    const isOwnRules = isFromHere && deps.peerMode?.(workspace) === "own_rules";
    const peer = isOwnRules ? undefined : caused;
    // The thread's "always" answers apply only in the folder they were given
    // in, as do those a chat a model started inherits from the chats above it.
    const ownRules = () => [...inheritedRules(deps.db, deps.eventsOf, thread, workspace), ...threadRules(sinceWorkspaceChange(events))];
    const rules = { owner: deps.ownerRules?.() ?? [], thread: peer ? [] : ownRules() };
    const yolo = yoloFor(thread, reply, workspace, unrecorded);
    const verdict = check(rules.owner, rules.thread, call.name, call.input, workspace, yolo);
    const { summary } = verdict;
    // An ask the owner's rules make from a folder above is answered here, so
    // this chat's "Always" for the path settles it.
    const above = verdict.effect === "deny" ? "allow" : effectAbove(deps.db, rules.owner, { tool: call.name, input: call.input }, thread, workspace);
    const isAllowedHere = decide(rules.thread, { tool: call.name, resource: summary }) === "allow";
    const asksAbove = above === "ask" && verdict.effect === "allow" && !isAllowedHere;
    const asks = asksAbove ? [summary] : verdict.asks;
    const asksForPeer = peer !== undefined && verdict.effect === "allow" && !READS.has(call.name);
    const asksUnrewindable = yolo !== undefined && about.unrewindable && verdict.effect !== "deny";
    let effect = asksForPeer || asksUnrewindable || asksAbove ? "ask" : verdict.effect;
    if (above === "deny") effect = "deny";
    if (effect === "allow") return true;
    if (effect === "deny") {
      refuse(DENIED_BY_RULE);
      return false;
    }
    if (signal.aborted) return false;

    const wantsNetwork = asks.some((resource) => isNetworkAsk(call.name, resource, summary));
    const networkReason = call.name === "run_command" ? WANTS_NETWORK : BROWSER_WANTS_NETWORK;
    const ruleReason = verdict.reason ?? (wantsNetwork ? networkReason : undefined);
    let reason = ruleReason ?? `No rule allows ${call.name} here.`;
    if (asksAbove) reason = ASKED_ABOVE;
    if (asksForPeer) reason = `A message from another chat caused this ${call.name}.`;
    // Allowing the call also gives it the network, or runs what the risk
    // check flagged, so the card still says that.
    if (asksUnrewindable) reason = ruleReason === undefined ? UNREWINDABLE : `${UNREWINDABLE} ${ruleReason}`;
    const request: OwnerAsk & { asks: string[] } = { tool: call.name, reason, summary, asks };
    // Allowed once only: no rule can stand in for a snapshot, and a rule on
    // upload paths can't name the site, so "Always" would send the same files
    // to any page (docs/spec/browser.md says "to that site, in that chat").
    if (asksUnrewindable || call.name === "browser_upload") request.once = true;
    const decision = await askOwner(thread, reply, call, request, peer, signal);
    if (decision === "deny") refuse(DENIED_BY_OWNER);
    return decision === "allow_once" || decision === "allow_always";
  }

  // Asks the owner about a call and waits. In peer mode the ask names the
  // chat that caused it and can only be allowed once.
  async function askOwner(thread: string, reply: AskingReply, call: ToolCall, request: OwnerAsk & { asks?: string[] }, peer: Asked["peer"], signal: AbortSignal) {
    const askId = crypto.randomUUID();
    const owner = waitForAnswer(askId, signal);
    const data: Asked = { executionId: reply.executionId, callId: call.id, askId, asks: [], ...request };
    if (peer) {
      data.peer = peer;
      data.once = true;
    }
    deps.append({ thread, type: "perm.asked", data });
    return owner;
  }

  // An agent's call desk can't map to one of its tools (docs/spec/acp.md,
  // decision 4) asks every time, except in YOLO + network, the owner's own
  // work: there it runs unasked unless the owner's rules deny its name or a
  // yolo.alwaysAsk row names it. resource: the call as the card would show it.
  // isCommand: a command whose text desk couldn't read, which the risk check
  // asks about, as it does for run_command text it can't read.
  function unmappedUnderYolo(thread: string, reply: AskingReply, workspace: string, tool: string, resource: string, isCommand: boolean): "allow" | "deny" | "ask" {
    const yolo = yoloFor(thread, reply, workspace, undefined);
    if (yolo?.mode !== "yolo_network") return "ask";
    if (decide(deps.ownerRules?.() ?? [], { tool, resource }) === "deny") return "deny";
    const isRiskChecked = isCommand && yolo.riskCheck !== false;
    if (isRiskChecked) return "ask";
    const asking = yolo.alwaysAsk.map((row) => ({ ...row, effect: "deny" as const }));
    return decide(asking, { tool, resource }) === "deny" ? "ask" : "allow";
  }

  // A tool's own ask; a refusal is the tool's to report.
  async function askForTool(thread: string, reply: AskingReply, call: ToolCall, request: OwnerAsk, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    const peer = reply.peer ? causedBy(deps.eventsOf(thread), reply.peer) : undefined;
    const decision = await askOwner(thread, reply, call, request, peer, signal);
    return decision === "allow_once" || decision === "allow_always";
  }

  // The owner's answer to an ask: "unknown" when this thread never asked it,
  // "closed" when it is already answered or its call has ended, "once" for
  // "always" on an ask that can only be allowed once.
  function answer(thread: string, askId: string, decision: Answer): "answered" | "unknown" | "closed" | "once" {
    const events = deps.eventsOf(thread);
    const asked = events.find((event) => event.type === "perm.asked" && (event.data as Asked).askId === askId);
    if (!asked) return "unknown";
    const { callId, tool, asks, once, pairs, summary } = asked.data as Asked;
    if (once && decision === "allow_always") return "once";
    const isAnswered = events.some((event) => event.type === "perm.answered" && (event.data as Answered).askId === askId);
    const hasEnded = events.some((event) => event.type === "tool.ended" && (event.data as EventData["tool.ended"]).callId === callId);
    const resolve = waiting.get(askId);
    if (isAnswered || hasEnded || !resolve) return "closed";

    const writes: AppendInput[] = [{ thread, type: "perm.answered", data: { askId, decision } }];
    if (decision === "allow_always") {
      for (const resource of asks) {
        const ruleTool = isNetworkAsk(tool, resource, summary) ? "run_command" : tool;
        writes.push({ thread, type: "perm.rule", data: { rule: alwaysRule({ tool: ruleTool, resource }) } });
      }
      // Never a rule: no wildcard or thread rule can stand in for a pair. It
      // names the folders the card showed, and holds only for those.
      for (const pair of pairs ?? []) {
        const paired: EventData["peer.paired"] = { target: pair.target };
        if (pair.workspaces) paired.workspaces = pair.workspaces;
        writes.push({ thread: pair.sender, type: "peer.paired", data: paired });
      }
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

  return { mayRun, askForTool, unmappedUnderYolo, answer, cancelWaiting };
}
