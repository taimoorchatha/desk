// Shared by the child-chat web tests: events, a store, and a fake DOM to render in.
import type { StoredEvent } from "../../src/types.ts";

let cursor = 0;
export function event(thread: string, type: string, data: unknown): StoredEvent {
  cursor += 1;
  return { id: `e${cursor}`, origin: "n", originSeq: cursor, thread, type, v: 1, at: `${cursor}`.padStart(4, "0"), epoch: 0, data, cursor };
}
export const created = (thread: string, title: string, extra: object = {}) =>
  event(thread, "thread.created", { title, model: "claude-sonnet-4-6", effort: "high", system: "s", workspace: "/w", ...extra });
export const childOf = (parent: string, by: "owner" | "model" | "workflow" = "owner", budget?: number) => ({ parent: { thread: parent, by, depth: 1, budget } });
export const asked = (thread: string, askId: string) => event(thread, "perm.asked", { askId });
export const answered = (thread: string, askId: string) => event(thread, "perm.answered", { askId, decision: "allow" });

export const reactProps = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
export function find(at: any, match: (node: any) => boolean): any {
  if (match(at)) return at;
  for (const child of at.childNodes ?? []) {
    const found = find(child, match);
    if (found) return found;
  }
}
export function findAll(at: any, match: (node: any) => boolean, found: any[] = []): any[] {
  if (match(at)) found.push(at);
  for (const child of at.childNodes ?? []) findAll(child, match, found);
  return found;
}
