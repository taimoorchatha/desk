// How a step's tool calls are grouped to run, how each shows in the timeline,
// and how each gets its one result. Running state stays in reply.ts: these
// take what they need from it.
import type { ToolCall } from "../llm/content.ts";
import { runTool } from "../tools/registry.ts";
import type { AppendInput, EventData, OwnerAsk, PeerStart, StoredEvent, ToolCtx, ToolDef, ToolKind } from "../types.ts";
import type { createAsks } from "./asks.ts";

const MAX_PARALLEL = 8;

// Every request resends every image, so a chat keeps at most this many
// (docs/spec/browser.md, "Why 20"). Any tool's images count, not just the browser's.
export const MAX_CHAT_IMAGES = 20;
export const IMAGE_CAP_NOTE = `This chat has had ${MAX_CHAT_IMAGES} screenshots, desk's limit. Read the page as text or a snapshot instead.`;

type Asked = EventData["perm.asked"];
type Answered = EventData["perm.answered"];
// What the single writer needs: after a restart only the log has it.
export type CallLedger = { executionId: string; endedCalls: Set<string> };
type CallingReply = CallLedger & { stopped: boolean; peer?: PeerStart };
// Passed to runCall rather than given here, since asks itself writes through endCalls.
type Asks = Pick<ReturnType<typeof createAsks>, "mayRun" | "askForTool">;

export type CallDeps = {
  append: (...inputs: AppendInput[]) => void;
  // The thread's events, from the reply loop's cache.
  eventsOf: (thread: string) => StoredEvent[];
  readEnvFiles: (workspace: string) => boolean;
  // How many images the thread's chat has kept so far (chatImages).
  imagesIn: (thread: string) => number;
  // The second argument is snapshot's own: it names files it couldn't read.
  checkpoint?: (workspace: string, deps?: { skipped: (paths: string[]) => void }) => Promise<string>;
  // What a snapshot doesn't keep, listed for YOLO's risk check in a chat in YOLO.
  unrecorded?: (workspace: string) => Promise<Unrecorded>;
};

// The paths checkpoints don't keep (unrecordedPaths), or "too many" to check.
type Unrecorded = string[] | "too many";

export function createCalls(deps: CallDeps) {
  // The only writer of tool.ended. A call that already ended is skipped, so
  // whichever writer comes first wins. `alongWith` goes in the same transaction.
  function endCalls(thread: string, reply: CallLedger, results: EventData["tool.ended"][], alongWith: AppendInput[] = []) {
    const fresh = results.filter((result) => !reply.endedCalls.has(result.callId));
    deps.append(...alongWith, ...fresh.map((data): AppendInput => ({ thread, type: "tool.ended", data })));
    // Only once written, so a failed write leaves the call open for another writer.
    for (const result of fresh) reply.endedCalls.add(result.callId);
  }

  // Ends every call of this execution that has no result yet, so each tool_use
  // stays paired when the execution stops early. Late results are then skipped.
  // An ask still open is answered "cancelled" in the same transaction.
  // `notRunOutputs` gives, by tool name, what to say for a call whose card was
  // still open, where the tool is known not to have acted yet.
  function endOpenCalls(thread: string, reply: CallLedger, output: string, notRunOutputs: Record<string, string> = {}) {
    const { executionId } = reply;
    const events = deps.eventsOf(thread);
    const answered = new Set(events.filter((event) => event.type === "perm.answered").map((event) => (event.data as Answered).askId));
    const startedCalls: string[] = [];
    const cancelled: AppendInput[] = [];
    const notRunByCall = new Map<string, string>();
    for (const event of events) {
      const started = event.data as EventData["tool.started"];
      const isThisExecution = event.type === "tool.started" && started.executionId === executionId;
      if (isThisExecution) startedCalls.push(started.callId);
      const asked = event.data as Asked;
      const isOpenAsk = event.type === "perm.asked" && asked.executionId === executionId && !answered.has(asked.askId);
      if (!isOpenAsk) continue;
      cancelled.push({ thread, type: "perm.answered", data: { askId: asked.askId, decision: "cancelled" } });
      // Own keys only: the model chose this name, and "__proto__" or "toString" would find a member of Object.prototype.
      const notRun = Object.hasOwn(notRunOutputs, asked.tool) ? notRunOutputs[asked.tool] : undefined;
      if (notRun) notRunByCall.set(asked.callId, notRun);
    }
    const aborted = startedCalls.map((callId): EventData["tool.ended"] => ({ executionId, callId, status: "aborted", output: notRunByCall.get(callId) ?? output, ms: 0 }));
    endCalls(thread, reply, aborted, cancelled);
  }

  // `about` is what the step knows about this call that the rules don't.
  // Its cards wait on the call's own signal, which for an agent's call of
  // desk's tools also fires when the agent's turn ends (src/agents/desk-tools.ts).
  async function runCall(asks: Asks, thread: string, reply: CallingReply, call: ToolCall, defs: ToolDef[], ctx: ToolCtx, about: { unrewindable: boolean; unrecorded?: () => Promise<Unrecorded> }) {
    if (!(await asks.mayRun(thread, reply, call, ctx.workspace, about, ctx.signal))) return;
    const startedAt = Date.now();
    const ask = (request: OwnerAsk) => asks.askForTool(thread, reply, call, request, ctx.signal);
    // Read after any approval wait, so a switch turned off meanwhile holds.
    const callCtx = { ...ctx, call: call.id, ask, readEnvFiles: deps.readEnvFiles(ctx.workspace) };
    const result = await runTool(defs, { name: call.name, input: call.input }, callCtx);
    const ms = Date.now() - startedAt;
    const { executionId } = reply;
    // A tool that obeys Stop returns before the stop path ends the open calls,
    // so its result is the one kept: it must still show as aborted. Its own
    // output stays, since it says what the tool did before it stopped.
    const status = reply.stopped ? "aborted" : result.status;
    const data: EventData["tool.ended"] = { executionId, callId: call.id, status, output: result.output, ms };
    if (result.display) data.display = result.display;
    // Read and written with no await between, so parallel calls can't both take the last room.
    const room = Math.max(0, MAX_CHAT_IMAGES - deps.imagesIn(thread));
    const images = result.images ?? [];
    if (images.length > room) data.output += `\n\n${IMAGE_CAP_NOTE}`;
    if (images.length > 0 && room > 0) data.images = images.slice(0, room);
    endCalls(thread, reply, [data]);
  }

  // One command can leave thousands of unreadable files, or make git print a
  // page of errors, and every step stores these again in its event.
  const MAX_SKIPPED_NAMED = 5;
  const MAX_REASON = 500;

  // Records the workspace before a step that may change it, so the owner can
  // rewind to there. A failed snapshot is reported and the step still runs:
  // the owner asked for the work, and rewind is the fallback, not the gate.
  async function checkpoint(thread: string, reply: CallLedger, stepNumber: number, workspace: string): Promise<string | undefined> {
    if (!deps.checkpoint || workspace === "") return;
    let skipped: string[] = [];
    try {
      const commit = await deps.checkpoint(workspace, { skipped: (paths) => (skipped = paths) });
      // The folder is named, since the thread may work in another one later.
      const data: EventData["checkpoint.created"] = { executionId: reply.executionId, step: stepNumber, commit, workspace };
      if (skipped.length > 0) data.skipped = skipped.slice(0, MAX_SKIPPED_NAMED);
      if (skipped.length > MAX_SKIPPED_NAMED) data.skippedCount = skipped.length;
      deps.append({ thread, type: "checkpoint.created", data });
      return commit;
    } catch (err) {
      console.error(`desk: no checkpoint before step ${stepNumber} of thread ${thread}`, err);
      // The owner would otherwise find out only when a rewind has nothing to go back to.
      const message = err instanceof Error ? err.message : String(err);
      const reason = message.length > MAX_REASON ? `${message.slice(0, MAX_REASON)}…` : message;
      deps.append({ thread, type: "checkpoint.failed", data: { executionId: reply.executionId, step: stepNumber, workspace, reason } });
    }
  }

  // What the snapshot just made doesn't keep, listed the first time a call
  // under YOLO asks for it (asks.ts) and kept for the rest of the step, since
  // YOLO may be turned on mid-step. A file a call made since the snapshot
  // counts as not kept too, which can only add asks.
  function unrecordedAfter(workspace: string): (() => Promise<Unrecorded>) | undefined {
    const list = deps.unrecorded;
    if (!list) return undefined;
    let listed: Promise<Unrecorded> | undefined;
    return () => {
      listed ??= list(workspace).catch((err) => {
        console.error(`desk: can't list what checkpoints don't keep in ${workspace}`, err);
        // Not knowing, the risk check asks before every change it would look at.
        return "too many" as const;
      });
      return listed;
    };
  }

  // The checkpoint before a step whose calls may change files, if one was
  // made, the calls rewind couldn't undo, and how to list what it doesn't keep.
  async function checkpointStep(thread: string, reply: CallLedger, stepNumber: number, calls: ToolCall[], defs: ToolDef[], workspace: string) {
    const changing = calls.filter((call) => {
      const def = defs.find((candidate) => candidate.name === call.name);
      const mayChangeFiles = def?.parallel === false && def.checkpoint !== false;
      return mayChangeFiles;
    });
    const commit = changing.length > 0 ? await checkpoint(thread, reply, stepNumber, workspace) : undefined;
    // With no snapshot, rewind can't undo what these calls change.
    const unrewindable = commit === undefined ? changing : [];
    const unrecorded = commit === undefined ? undefined : unrecordedAfter(workspace);
    return { commit, unrewindable, unrecorded };
  }

  return { endCalls, endOpenCalls, runCall, checkpointStep };
}

// Neighbouring calls that change nothing run together; any other call runs alone.
export function batches(calls: ToolCall[], defs: ToolDef[]): ToolCall[][] {
  const groups: { parallel: boolean; calls: ToolCall[] }[] = [];
  for (const call of calls) {
    const parallel = defs.find((def) => def.name === call.name)?.parallel === true;
    const group = groups.at(-1);
    const joinsGroup = group !== undefined && parallel && group.parallel && group.calls.length < MAX_PARALLEL;
    if (joinsGroup) group.calls.push(call);
    else groups.push({ parallel, calls: [call] });
  }
  return groups.map((group) => group.calls);
}

// The timeline line for a call; one the tool can't parse still gets a title.
export function describe(call: ToolCall, defs: ToolDef[]): { title: string; kind: ToolKind } {
  const def = defs.find((candidate) => candidate.name === call.name);
  if (!def) return { title: call.name, kind: "other" };
  try {
    return { title: def.title(def.parse(call.input)), kind: def.kind };
  } catch {
    return { title: call.name, kind: def.kind };
  }
}
