// Everything one move of a chat to another folder writes, as one list for
// one transaction: the move, then what follows from it. The owner's route and
// the model's change_workspace tool share it, so both leave the same log.
// It reads and returns in one synchronous run; the caller appends at once, so
// no claim or message can land between what was read and what is written.
// See docs/spec/workspace-change.md, "What one change writes".
import type { Database } from "bun:sqlite";
import { branchView } from "../branches/view.ts";
import { providerOf } from "../llm/providers.ts";
import { latestClaims } from "../peers/claim-state.ts";
import { waitingMessages } from "../peers/release.ts";
import { cleanTitle } from "../peers/seam.ts";
import { threadRules } from "../permissions/rules.ts";
import { eventsOfTypes, threadEvents, threadMode } from "../store/events.ts";
import type { AppendInput, EventData, PeerPending } from "../types.ts";
import { currentWorkspace, sinceWorkspaceChange } from "./current.ts";

// Fixed desk text with no path in it, as every operator note is; the model
// can run pwd. Only the owner's move writes it: the model's own move is told
// by its tool result.
export const MOVED_NOTE =
  "The owner moved this chat to another workspace folder. From here on, files and commands are in the new folder; " +
  "paths and file contents from earlier in this conversation refer to the old one. Re-read files before editing them.";
const WITHDRAWN = "this chat moved to another workspace before reading it";

// keepRules is the owner's choice; the model's move never keeps them.
export type Move = { by: "owner" | "model"; callId?: string; keepRules?: boolean };

// `to` is a real path that passed checkFolder and isn't the current folder.
// askers are the chats that got a "not read" answer, for the caller to wake.
export function moveWrites(db: Database, thread: string, to: string, move: Move): { writes: AppendInput[]; askers: string[] } {
  const events = threadEvents(db, thread);
  const previous = currentWorkspace(events)!;
  const changed: EventData["thread.workspace_changed"] = { workspace: to, previous, by: move.by };
  if (move.callId) changed.callId = move.callId;
  const writes: AppendInput[] = [{ thread, type: "thread.workspace_changed", data: changed }];

  // "Always" answers were given for the old folder. Kept ones are copied
  // after the move, so the log says exactly which rules apply. A branch's
  // asks apply the ones it inherited too, so they are read from its view.
  const keepsRules = move.by === "owner" && move.keepRules === true;
  const view = keepsRules ? branchView((id) => threadEvents(db, id), thread) : [];
  const kept = threadRules(sinceWorkspaceChange(view));
  for (const rule of kept) writes.push({ thread, type: "perm.rule", data: { rule } });
  // The owner turned YOLO on for the old folder (docs/spec/yolo.md).
  const isYolo = threadMode(db, thread).mode !== "default";
  if (isYolo) writes.push({ thread, type: "perm.mode_changed", data: { mode: "default", by: "moved" } });

  // This chat's claims in the old folder, lapsed or not, so other chats
  // there can write those files at once.
  const claims = latestClaims(eventsOfTypes(db, ["file.claimed", "file.released"]), previous);
  for (const [path, claim] of claims) {
    const isMine = (claim.data as EventData["file.claimed"]).thread === thread;
    if (isMine) writes.push({ thread, type: "file.released", data: { path, thread, workspace: previous } });
  }

  // Messages waiting here were allowed to reach the old folder; read in the
  // new one, an answer could carry its files to a chat the owner never
  // allowed. So each is withdrawn, and a question is answered as not read.
  const created = events.find((event) => event.type === "thread.created")!.data as EventData["thread.created"];
  let title = "";
  for (const event of events) {
    const namesIt = event.type === "thread.created" || event.type === "thread.renamed";
    if (namesIt) title = cleanTitle((event.data as { title: string }).title);
  }
  const askers: string[] = [];
  for (const waiting of waitingMessages(events)) {
    writes.push({ thread, type: "peer.withdrawn", data: { message: waiting.message, reason: WITHDRAWN } });
    if (waiting.kind !== "ask") continue;
    const text =
      `Answer from chat "${title}" (${thread}): not read. The chat moved to another workspace before reading this question, ` +
      "so it went unanswered. Ask again if it still matters.";
    const sender = { title, workspace: to, provider: providerOf(created), trusted: false };
    const { origin, originThread, hops } = waiting;
    const answer: PeerPending = { message: crypto.randomUUID(), kind: "answer", from: { thread }, inReplyTo: waiting.message, sender, text, origin, originThread, hops };
    if (waiting.originWorkspace) answer.originWorkspace = waiting.originWorkspace;
    writes.push({ thread: waiting.from.thread, type: "peer.pending", data: answer });
    askers.push(waiting.from.thread);
  }

  if (move.by === "owner") writes.push({ thread, type: "msg.system", data: { text: MOVED_NOTE } });
  return { writes, askers };
}
