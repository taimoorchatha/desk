// Claim marks in a chat's header: the files this chat is working on, and
// those other chats in its workspace hold, each with the owner's override.
import { useEffect, useState } from "react";
import { claimLapsesAt, latestClaims } from "../../../peers/claim-state.ts";
import type { EventData, StoredEvent } from "../../../types.ts";
import { deskFetch } from "../../api.ts";
import type { ChatHeaderProps } from "../../slots.tsx";
import { useStore, useThreads } from "../../store.ts";

// Every header reads the same claim events, so they're gathered once per change.
let cached: { from: Map<string, StoredEvent[]>; claims: StoredEvent[] } | undefined;
function claimEvents(byThread: Map<string, StoredEvent[]>): StoredEvent[] {
  if (cached?.from === byThread) return cached.claims;
  const isClaim = (event: StoredEvent) => event.type === "file.claimed" || event.type === "file.released";
  const claims = [...byThread.values()].flatMap((events) => events.filter(isClaim)).sort((a, b) => a.cursor - b.cursor);
  cached = { from: byThread, claims };
  return claims;
}

// Claims lapse with time alone, so the marks are checked again now and then.
function useNow(everyMs: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

export function ClaimMarks({ thread }: ChatHeaderProps) {
  const store = useStore();
  const threads = useThreads(store);
  const now = useNow(30_000);
  const [error, setError] = useState<string | null>(null);
  const byThread = store.get().events;
  const created = byThread.get(thread)?.find((event) => event.type === "thread.created");
  const workspace = (created?.data as EventData["thread.created"] | undefined)?.workspace;
  if (!workspace) return null;

  const live: { path: string; holder: string }[] = [];
  for (const [path, claim] of latestClaims(claimEvents(byThread), workspace)) {
    const holder = (claim.data as EventData["file.claimed"]).thread;
    const lapses = claimLapsesAt(claim, byThread.get(holder) ?? []);
    if (lapses === undefined || now < lapses) live.push({ path, holder });
  }
  const own = live.filter((claim) => claim.holder === thread).map((claim) => claim.path);
  const others = live.filter((claim) => claim.holder !== thread);
  const titleOf = (id: string) => threads.find((summary) => summary.id === id)?.title ?? id;

  // The holder's claim goes, so this chat's next write isn't refused.
  async function release(holder: string, path: string) {
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ release: path }) };
    const res = await deskFetch(`/api/threads/${holder}/peers`, init).catch((err) => new Response(String(err), { status: 599 }));
    setError(res.ok ? null : await res.text());
  }

  if (live.length === 0) return null;
  return (
    <div className="peer-header">
      {own.length > 0 && <span className="peer-claims">Working on {own.join(", ")}</span>}
      {others.map(({ path, holder }) => (
        <span key={path} className="peer-claims">
          {path}: chat {titleOf(holder)} is working on it{" "}
          <button className="link" onClick={() => void release(holder, path)}>Let this chat write it anyway</button>
        </span>
      ))}
      {error && <span className="error">{error}</span>}
    </div>
  );
}
