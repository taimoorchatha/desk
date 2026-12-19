// Chats under chats (docs/spec/child-chats.md): where each thread sits in its
// family, kept in four columns of `threads` so nothing reads events for it.
// A child's family is its parent's; a branch's is its chat's, at its chat's
// depth, so a branch of a child counts as deep as the child.
import type { Database } from "bun:sqlite";
import type { ChildOf, EventData } from "../types.ts";

type Lineage = { parent: string | null; parent_by: ChildOf["by"] | null; depth: number; root: string };
type FamilyRow = { id: string; chat: string; parent: string | null; depth: number; root: string };

function familyRow(db: Database, thread: string): FamilyRow | null {
  return db.query<FamilyRow, [string]>("SELECT id, chat, parent, depth, root FROM threads WHERE id = ?").get(thread);
}

// Runs inside the append's transaction, right after the thread's row is inserted.
export function projectLineage(db: Database, thread: string, created: EventData["thread.created"]): void {
  let lineage: Lineage = { parent: null, parent_by: null, depth: 0, root: thread };
  if (created.branch) {
    const chat = familyRow(db, created.branch.chat);
    lineage = { parent: null, parent_by: null, depth: chat?.depth ?? 0, root: chat?.root ?? created.branch.chat };
  } else if (created.parent) {
    const parent = familyRow(db, created.parent.thread);
    lineage = { parent: created.parent.thread, parent_by: created.parent.by, depth: created.parent.depth, root: parent?.root ?? created.parent.thread };
  }
  const sql = "UPDATE threads SET parent = ?, parent_by = ?, depth = ?, root = ? WHERE id = ?";
  db.query(sql).run(lineage.parent, lineage.parent_by, lineage.depth, lineage.root, thread);
}

// The chats above a thread, nearest first. A branch has no parent of its own:
// it sits where its chat sits. One indexed lookup per level, so at most the
// depth limit plus one.
export function ancestors(db: Database, thread: string): string[] {
  const found: string[] = [];
  let row = familyRow(db, thread);
  while (row) {
    const isBranch = row.chat !== row.id;
    const up = isBranch ? familyRow(db, row.chat)?.parent : row.parent;
    if (!up) break;
    found.push(up);
    row = familyRow(db, up);
  }
  return found;
}

// The chats above a thread along links a model or a workflow made, nearest
// first. The climb stops at a chat the owner started under another: the
// owner chose to start it there, so nothing above it binds it. A branch has
// no link of its own: it sits where its chat sits.
export function startedAbove(db: Database, thread: string): string[] {
  const sql = "SELECT parent, parent_by FROM threads WHERE id = (SELECT chat FROM threads WHERE id = ?)";
  const linkOf = (id: string) => db.query<{ parent: string | null; parent_by: ChildOf["by"] | null }, [string]>(sql).get(id);
  const found: string[] = [];
  let link = linkOf(thread);
  while (link?.parent && link.parent_by !== "owner") {
    found.push(link.parent);
    link = linkOf(link.parent);
  }
  return found;
}

// Every thread below this one: its children, theirs, and the branches of
// each, since a child's branch is part of that child's chat. Not this
// thread's own branches, which sit beside it rather than under it.
export function descendants(db: Database, thread: string): string[] {
  const sql = `
    WITH RECURSIVE below(id) AS (
      SELECT id FROM threads WHERE parent = ?
      UNION
      SELECT threads.id FROM threads JOIN below ON threads.parent = below.id OR (threads.chat = below.id AND threads.id != below.id)
    )
    SELECT id FROM below`;
  return db.query<{ id: string }, [string]>(sql).all(thread).map((row) => row.id);
}

// A model-started child's id, derived from the call that made it, so a
// restart can name the chat from tool.started alone and a retried call finds
// the same chat. A UUID version 8 (RFC 9562), from a SHA-256 of the three ids.
export function childId(parent: string, execution: string, call: string): string {
  const hash = new Bun.CryptoHasher("sha256").update(`${parent}\0${execution}\0${call}`).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x80;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
