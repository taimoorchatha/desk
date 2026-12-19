// The "Always" answers a chat a model started inherits (docs/spec/child-chats.md,
// decision 5): those of each chat above it that works in the same folder now.
// The owner gave them for that folder; a chat above in another folder passes
// nothing down. The walk climbs only links a model or a workflow made: a chat
// the owner started under another reads only its own rules, like any new
// chat, so nothing above it reaches the chats under it either.
import type { Database } from "bun:sqlite";
import { threadRules } from "../permissions/rules.ts";
import { threadWorkspace } from "../store/events.ts";
import type { ChildOf, PermissionRule, StoredEvent } from "../types.ts";
import { sinceWorkspaceChange } from "../workspace/current.ts";

type Link = { parent: string | null; parent_by: ChildOf["by"] | null };

// A branch has no link of its own: it sits where its chat sits.
function linkOf(db: Database, thread: string): Link | null {
  const sql = "SELECT parent, parent_by FROM threads WHERE id = (SELECT chat FROM threads WHERE id = ?)";
  return db.query<Link, [string]>(sql).get(thread);
}

// viewOf is the reply loop's thread cache, so a branch above reads the rules
// it inherited from its chat too. At most the depth limit of views.
export function inheritedRules(db: Database, viewOf: (thread: string) => StoredEvent[], thread: string, workspace: string): PermissionRule[] {
  const rules: PermissionRule[] = [];
  let link = linkOf(db, thread);
  while (link?.parent && link.parent_by !== "owner") {
    const above = link.parent;
    if (threadWorkspace(db, above) === workspace) rules.push(...threadRules(sinceWorkspaceChange(viewOf(above))));
    link = linkOf(db, above);
  }
  return rules;
}
