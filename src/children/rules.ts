// The "Always" answers a chat a model started inherits (docs/spec/child-chats.md,
// decision 5): those of each chat above it that works in the same folder now.
// The owner gave them for that folder; a chat above in another folder passes
// nothing down. The walk climbs only links a model or a workflow made: a chat
// the owner started under another reads only its own rules, like any new
// chat, so nothing above it reaches the chats under it either. The owner's
// rules on paths bind it as the chats above it see them, too (effectAbove).
import type { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { check, threadRules } from "../permissions/rules.ts";
import { threadWorkspace } from "../store/events.ts";
import { startedAbove } from "../store/lineage.ts";
import type { PermissionEffect, PermissionRule, StoredEvent } from "../types.ts";
import { sinceWorkspaceChange } from "../workspace/current.ts";

// viewOf is the reply loop's thread cache, so a branch above reads the rules
// it inherited from its chat too. At most the depth limit of views.
export function inheritedRules(db: Database, viewOf: (thread: string) => StoredEvent[], thread: string, workspace: string): PermissionRule[] {
  const sameFolder = startedAbove(db, thread).filter((above) => threadWorkspace(db, above) === workspace);
  return sameFolder.flatMap((above) => threadRules(sinceWorkspaceChange(viewOf(above))));
}

// The call's paths made absolute, so they read the same from another folder.
// start_chat's folder is its own; one under `~` is already absolute.
function absolutePaths(input: unknown, workspace: string): Record<string, unknown> {
  const fields = { ...(typeof input === "object" && input !== null ? input : {}) } as Record<string, unknown>;
  fields.path = resolve(workspace, typeof fields.path === "string" ? fields.path : ".");
  const folder = typeof fields.folder === "string" ? fields.folder : ".";
  if (!folder.startsWith("~")) fields.folder = resolve(workspace, folder);
  if (Array.isArray(fields.paths)) fields.paths = fields.paths.map((path) => (typeof path === "string" ? resolve(workspace, path) : path));
  return fields;
}

// The owner's rules match a path relative to the chat's folder, so a deny on
// secrets/* would not bind a chat a model started in secrets/, where the same
// file is just key.txt. So a call of such a chat is also checked, by the
// owner's and desk's rules, as each chat above it would see it from its own
// folder, and the strictest verdict holds: never looser than the chats above
// (docs/spec/child-chats.md, decision 5). A command line reads the same from
// any folder, so only path calls are checked again. So does a connector's call,
// named `<server>__<tool>`, whose resource is "" from every folder: asks.ts
// matches "Always" on an ask from above against the card's text, which for a
// connector is its arguments, so checking it again asked on every new query.
export function effectAbove(db: Database, owner: PermissionRule[], call: { tool: string; input: unknown }, thread: string, workspace: string): PermissionEffect {
  const isConnector = call.tool.includes("__");
  if (call.tool === "run_command" || isConnector) return "allow";
  const folders = startedAbove(db, thread).map((above) => threadWorkspace(db, above));
  const elsewhere = folders.filter((folder): folder is string => folder !== undefined && folder !== workspace);
  if (elsewhere.length === 0) return "allow";
  const absolute = absolutePaths(call.input, workspace);
  const effects = elsewhere.map((folder) => check(owner, [], call.tool, absolute, folder).effect);
  if (effects.includes("deny")) return "deny";
  return effects.includes("ask") ? "ask" : "allow";
}
