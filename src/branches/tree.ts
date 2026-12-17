// How a chat's threads relate, for the branch switcher and the tree. Pure,
// with no Bun APIs, so the browser can use it too (docs/spec/branches.md).
import type { ThreadSummary } from "../types.ts";

export type BranchNode = { thread: ThreadSummary; children: BranchNode[] };

// The chat's threads as a tree under its root, each thread's branches oldest
// first (ids are time-ordered). Side questions (btw) aren't branches of the
// chat's tree. Undefined when the root isn't among the threads.
export function treeOf(threads: ThreadSummary[], chat: string): BranchNode | undefined {
  const members = threads.filter((thread) => (thread.chat ?? thread.id) === chat && thread.kind !== "btw");
  const grow = (thread: ThreadSummary): BranchNode => {
    const children = members.filter((member) => member.branchFrom === thread.id).sort((a, b) => a.id.localeCompare(b.id));
    return { thread, children: children.map(grow) };
  };
  const root = members.find((thread) => thread.id === chat);
  return root && grow(root);
}

export type TreeRow = { thread: ThreadSummary; depth: number; hasChildren: boolean };

// The tree top to bottom as the popover lists it, without what is folded away.
export function rowsOf(node: BranchNode, folded: Set<string>, depth = 0): TreeRow[] {
  const here = { thread: node.thread, depth, hasChildren: node.children.length > 0 };
  if (folded.has(node.thread.id)) return [here];
  return [here, ...node.children.flatMap((child) => rowsOf(child, folded, depth + 1))];
}

// A thread's conversation items, in the order the model saw them.
export type Candidate = { id: string; updatedAt: string; order: string[] };
// The threads that continue a point with the same next item (null: they end there).
export type Group = { next: string | null; threads: Candidate[] };

// Where the candidates' histories part: for each point, the groups of threads
// by which item follows it, where there is more than one group. The point is
// an item's id, or null for the start of the conversation. Groups are ordered
// by their oldest thread, so the original comes first and the rest oldest
// first; a group's threads are the most recently active first.
export function switchPoints(candidates: Candidate[]): Map<string | null, Group[]> {
  const followers = new Map<string | null, Map<string | null, Candidate[]>>();
  for (const candidate of candidates) {
    let point: string | null = null;
    for (const next of [...candidate.order, null]) {
      const byNext = followers.get(point) ?? new Map<string | null, Candidate[]>();
      const sameNext = byNext.get(next) ?? [];
      sameNext.push(candidate);
      byNext.set(next, sameNext);
      followers.set(point, byNext);
      point = next;
    }
  }
  const points = new Map<string | null, Group[]>();
  for (const [point, byNext] of followers) {
    if (byNext.size < 2) continue;
    const groups = [...byNext].map(([next, threads]) => ({ next, threads: threads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }));
    const oldest = (group: Group) => group.threads.map((thread) => thread.id).sort()[0]!;
    points.set(point, groups.sort((a, b) => oldest(a).localeCompare(oldest(b))));
  }
  return points;
}
