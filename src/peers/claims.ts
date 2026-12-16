// File claims: when several chats work in one workspace, a file one of them
// is changing is left to it. A successful write_file or edit_file claims the
// file until that chat's execution ends plus 10 minutes, and another chat's
// write is refused, naming who holds it, so the two can talk it over. Claims
// are ordinary events, not locks on the disk: the owner's own edits aren't
// stopped, and claims never cross workspaces.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { eventsOfTypes } from "../store/events.ts";
import { fileHash } from "../tools/paths.ts";
import type { AppendInput, EventData, StoredEvent, ToolClaims } from "../types.ts";

export const CLAIM_MS = 10 * 60 * 1000;

export type ClaimDeps = {
  db: Database;
  append: (...inputs: AppendInput[]) => void;
  now: () => number;
  titleOf: (thread: string) => string;
  changedSince?: (workspace: string, commit: string) => Promise<string[]>;
};

type Claimed = EventData["file.claimed"];

export function createClaims(deps: ClaimDeps) {
  // What each chat last wrote to each file it claimed, by real path, so a
  // command isn't blamed for the holder's own edit made while it ran. Memory
  // only: after a restart, any change to a claimed file is reported.
  const lastWrites = new Map<string, Map<string, string>>();

  function currentHash(abs: string): string | undefined {
    return existsSync(abs) ? fileHash(readFileSync(abs)) : undefined;
  }
  // The latest claim on each file of a workspace, unless its holder released it.
  function latestClaims(workspace: string): Map<string, StoredEvent> {
    const claims = new Map<string, StoredEvent>();
    for (const event of eventsOfTypes(deps.db, ["file.claimed", "file.released"])) {
      const data = event.data as Claimed;
      if (data.workspace !== workspace) continue;
      const holder = (claims.get(data.path)?.data as Claimed | undefined)?.thread;
      if (event.type === "file.claimed") claims.set(data.path, event);
      if (event.type === "file.released" && holder === data.thread) claims.delete(data.path);
    }
    return claims;
  }

  // When a claim lapses: 10 minutes after the execution that made it ended,
  // or undefined while that execution still runs.
  function lapsesAt(claim: StoredEvent): number | undefined {
    const { thread } = claim.data as Claimed;
    const ended = eventsOfTypes(deps.db, ["execution.ended"], thread).find((event) => event.cursor > claim.cursor);
    if (!ended) return undefined;
    return Number(ended.at.slice(0, 13)) + CLAIM_MS;
  }

  function isLive(claim: StoredEvent): boolean {
    const lapses = lapsesAt(claim);
    return lapses === undefined || deps.now() < lapses;
  }

  function forThread(thread: string, workspace: string): ToolClaims {
    return {
      check(path: string) {
        const claim = latestClaims(workspace).get(path);
        const holder = (claim?.data as Claimed | undefined)?.thread;
        const isOthers = claim !== undefined && holder !== thread && isLive(claim);
        if (!isOthers) return undefined;
        return `${path} is being worked on by chat "${deps.titleOf(holder!)}" (${holder}). Ask it with ask_chat, send it a note, or wait.`;
      },
      // One claim per file per execution: a later execution's edit renews it.
      claim(path: string) {
        const abs = join(realpathSync(workspace), path);
        const written = lastWrites.get(thread) ?? new Map<string, string>();
        written.set(abs, currentHash(abs)!);
        lastWrites.set(thread, written);
        const claim = latestClaims(workspace).get(path);
        const isMineNow = claim !== undefined && (claim.data as Claimed).thread === thread && lapsesAt(claim) === undefined;
        if (isMineNow) return;
        deps.append({ thread, type: "file.claimed", data: { path, thread, workspace } });
      },
      held() {
        const byThread = new Map<string, string[]>();
        for (const [path, claim] of latestClaims(workspace)) {
          if (!isLive(claim)) continue;
          const holder = (claim.data as Claimed).thread;
          byThread.set(holder, [...(byThread.get(holder) ?? []), path]);
        }
        return byThread;
      },
    };
  }

  // A command can change any file, so it can't be refused in advance. After
  // a step that ran one, each file changed since its checkpoint that another
  // chat holds gets a note in both chats, which the owner sees too, unless
  // the file is just as its holder last wrote it.
  async function afterCommand(thread: string, workspace: string, commit: string) {
    if (!deps.changedSince) return;
    let changed: string[];
    try {
      changed = await deps.changedSince(workspace, commit);
    } catch (err) {
      console.error(`desk: couldn't check which files a command in ${thread} changed`, err);
      return;
    }
    const claims = latestClaims(workspace);
    const notes: AppendInput[] = [];
    for (const path of changed) {
      const claim = claims.get(path);
      const holder = (claim?.data as Claimed | undefined)?.thread;
      const isOthers = claim !== undefined && holder !== thread && isLive(claim);
      if (!isOthers) continue;
      const abs = join(realpathSync(workspace), path);
      const holderWrote = lastWrites.get(holder!)?.get(abs);
      const isHoldersOwn = holderWrote !== undefined && holderWrote === currentHash(abs);
      if (isHoldersOwn) continue;
      const who = (id: string) => `chat "${deps.titleOf(id)}" (${id})`;
      const text = `The command run by ${who(thread)} changed ${path}, which ${who(holder!)} was working on. Rewind can undo it.`;
      notes.push({ thread, type: "msg.system", data: { text } }, { thread: holder!, type: "msg.system", data: { text } });
    }
    if (notes.length > 0) deps.append(...notes);
  }

  return { forThread, afterCommand };
}
