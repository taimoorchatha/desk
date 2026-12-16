// The part of a step's tool context that depends on where the chat works:
// the folder, what the model has seen in it, and its file claims. The reply
// loop asks before every step, so a move takes effect at the next step and a
// call never sees its folder change under it.
// See docs/spec/workspace-change.md, "Where the current workspace is read".
import type { Database } from "bun:sqlite";
import { threadWorkspace } from "../store/events.ts";
import { swappedFolder } from "../tools/paths.ts";
import type { Seen, ToolClaims, ToolCtx } from "../types.ts";

export type WorkspaceContextDeps = {
  db: Database;
  claims: { forThread(thread: string, workspace: string): ToolClaims };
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
    return { ...base, workspace, seen: seenIn(thread, workspace), claims: deps.claims.forThread(thread, workspace) };
  }

  return { forStep };
}
