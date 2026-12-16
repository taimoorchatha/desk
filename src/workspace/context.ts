// The part of a step's tool context that depends on where the chat works:
// the folder, what the model has seen in it, and its file claims. The reply
// loop asks before every step, so a move takes effect at the next step and a
// call never sees its folder change under it.
// See docs/spec/workspace-change.md, "Where the current workspace is read".
import type { Database } from "bun:sqlite";
import { threadWorkspace } from "../store/events.ts";
import { swappedFolder } from "../tools/paths.ts";
import type { AppendInput, Seen, ToolClaims, ToolCtx } from "../types.ts";
import { moveWrites } from "./change.ts";
import { checkFolder } from "./folder.ts";

// append is the reply loop's single writer; wake takes a waiting message
// into a chat that is free. snapshot warms a folder's checkpoint store.
export type WorkspaceContextDeps = {
  db: Database;
  claims: { forThread(thread: string, workspace: string): ToolClaims };
  append: (...inputs: AppendInput[]) => void;
  wake: (thread: string) => void;
  snapshot?: (workspace: string) => Promise<string>;
};

// What the reply loop knows of a step's context without knowing the folder.
type StepBase = Omit<ToolCtx, "workspace" | "seen" | "claims">;

export function createWorkspaceContexts(deps: WorkspaceContextDeps) {
  // Files each thread's model has read or written, with the folder they
  // were seen in. Memory only, so after a restart a file must be read again
  // before it can be changed.
  const seenByThread = new Map<string, { workspace: string; seen: Map<string, Seen> }>();

  // In another folder the model's paths mean other files: after a move from
  // /proj to /proj/src, x.ts is the file it knew as src/x.ts. So what it saw
  // is forgotten, and it must read a file again before changing it.
  function seenIn(thread: string, workspace: string): Map<string, Seen> {
    const kept = seenByThread.get(thread);
    if (kept?.workspace === workspace) return kept.seen;
    const seen = new Map<string, Seen>();
    seenByThread.set(thread, { workspace, seen });
    return seen;
  }

  // One row and one realpath per step, however long the thread. The problem
  // is a stored folder that was removed or swapped for a link since: the
  // execution must end before the model is asked, with nothing run in it.
  function forStep(thread: string, base: StepBase): ToolCtx | { problem: string } {
    const workspace = threadWorkspace(deps.db, thread);
    // A thread from before M2 pins no tools, so its missing folder is never used.
    if (!workspace) return { ...base, workspace: "", seen: seenIn(thread, "") };
    const swapped = swappedFolder(workspace);
    if (swapped) return { problem: `${swapped} Move the chat to a folder to go on.` };
    const moveWorkspace = (folder: string, callId?: string) => move(thread, workspace, folder, callId);
    return { ...base, workspace, seen: seenIn(thread, workspace), claims: deps.claims.forThread(thread, workspace), moveWorkspace };
  }

  // The model's move, once the owner allowed it on a card that showed
  // `target`. The card may have been open for a long time, so the folder is
  // checked again: it must still pass, and still be the folder the card named
  // rather than a link put in its place since. No await from the check to
  // the append, so nothing lands between what moveWrites read and wrote.
  function move(thread: string, from: string, target: string, callId?: string): string | undefined {
    const checked = checkFolder(target, undefined, { forModel: true });
    if ("problem" in checked) return checked.problem;
    if (checked.folder !== target) return `${target} is now a link to ${checked.folder}, which isn't the folder the owner allowed`;
    if (movedSince(thread, from)) return "this chat moved to another folder while the owner was asked";
    const { writes, askers } = moveWrites(deps.db, thread, target, { by: "model", callId });
    deps.append(...writes);
    for (const asker of askers) deps.wake(asker);
    // As for a new thread: the first snapshot of a folder is the slow one.
    deps.snapshot?.(target).catch((err) => console.error(`desk: no first snapshot of ${target}`, err));
    return undefined;
  }

  // True when the chat no longer works in the folder a step was built for.
  // One row, so the reply loop can ask after every batch of calls.
  function movedSince(thread: string, workspace: string): boolean {
    return (threadWorkspace(deps.db, thread) ?? "") !== workspace;
  }

  return { forStep, movedSince };
}
