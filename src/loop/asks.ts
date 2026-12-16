// The owner's side of a tool call: whether it may run, waiting for the owner
// when the rules say to ask, and taking the owner's answer. Every write goes
// through the reply loop's single writer, which it is given.
import type Anthropic from "@anthropic-ai/sdk";
import type { Database } from "bun:sqlite";
import { alwaysRule, check, threadRules } from "../permissions/rules.ts";
import { threadEvents } from "../store/events.ts";
import type { AppendInput, EventData, PermissionDecision, PermissionRule } from "../types.ts";

const DENIED_BY_OWNER = "The owner denied this.";
const DENIED_BY_RULE = "A permission rule refused this.";

type Asked = EventData["perm.asked"];
type Answered = EventData["perm.answered"];
type Answer = Exclude<PermissionDecision, "cancelled">;
type CallLedger = { executionId: string; endedCalls: Set<string> };
type AskingReply = CallLedger & { stopped: boolean; controller: AbortController };

export type AskDeps = {
  db: Database;
  ownerRules?: () => PermissionRule[];
  append: (...inputs: AppendInput[]) => void;
  endCalls: (thread: string, reply: CallLedger, results: EventData["tool.ended"][]) => void;
};

export function createAsks(deps: AskDeps) {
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
  async function mayRun(thread: string, reply: AskingReply, call: Anthropic.ToolUseBlock, workspace: string): Promise<boolean> {
    const { executionId } = reply;
    const rules = { owner: deps.ownerRules?.() ?? [], thread: threadRules(threadEvents(deps.db, thread)) };
    const { effect, summary, asks } = check(rules.owner, rules.thread, call.name, call.input, workspace);
    if (effect === "allow") return true;
    const refuse = (output: string) => deps.endCalls(thread, reply, [{ executionId, callId: call.id, status: "error", output, ms: 0 }]);
    if (effect === "deny") {
      refuse(DENIED_BY_RULE);
      return false;
    }
    if (reply.stopped) return false;

    const askId = crypto.randomUUID();
    const reason = asks.includes("network") ? "The command asks for network access." : `No rule allows ${call.name} here.`;
    const owner = waitForAnswer(askId, reply.controller.signal);
    const data: Asked = { executionId, callId: call.id, askId, tool: call.name, reason, summary, asks };
    deps.append({ thread, type: "perm.asked", data });
    const decision = await owner;
    if (decision === "deny") refuse(DENIED_BY_OWNER);
    return decision === "allow_once" || decision === "allow_always";
  }

  // The owner's answer to an ask: "unknown" when this thread never asked it,
  // "closed" when it is already answered or its call has ended.
  function answer(thread: string, askId: string, decision: Answer): "answered" | "unknown" | "closed" {
    const events = threadEvents(deps.db, thread);
    const asked = events.find((event) => event.type === "perm.asked" && (event.data as Asked).askId === askId);
    if (!asked) return "unknown";
    const { callId, tool, asks } = asked.data as Asked;
    const isAnswered = events.some((event) => event.type === "perm.answered" && (event.data as Answered).askId === askId);
    const hasEnded = events.some((event) => event.type === "tool.ended" && (event.data as EventData["tool.ended"]).callId === callId);
    const resolve = waiting.get(askId);
    if (isAnswered || hasEnded || !resolve) return "closed";

    const writes: AppendInput[] = [{ thread, type: "perm.answered", data: { askId, decision } }];
    if (decision === "allow_always") {
      for (const resource of asks) writes.push({ thread, type: "perm.rule", data: { rule: alwaysRule({ tool, resource }) } });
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

  return { mayRun, answer, cancelWaiting };
}
