// The live wire protocol (WebSocket /api/live). Re-exported by src/types.ts.
import type { StoredEvent } from "./event-types.ts";

// ---------- Live wire protocol (WebSocket /api/live) ----------

// typing: the owner is typing in that chat, which holds other chats' messages back.
// open: every chat this tab's panes show, sent after hello and on each change;
// YOLO turns off in a chat no tab shows (docs/spec/yolo.md).
export type ClientFrame = { type: "hello"; after: number } | { type: "typing"; thread: string } | { type: "open"; threads: string[] };

export type PoolState = Extract<ServerFrame, { type: "pool.state" }>;

// The owner's live view of a chat's browser (docs/spec/browser.md, "Watching
// the agent's browser"): the page as a JPEG, the tabs as plain text, which tab
// is current, and whether the browser has the network. owner is set while the
// owner has taken the browser over (GitHub issue #109).
export type BrowserView = { jpeg: string; tabs: { id: string; url: string; title: string }[]; current: string; network: boolean; owner?: true };

export type ServerFrame =
  | { type: "event"; event: StoredEvent } // durable, replayed then live
  | { type: "synced"; cursor: number } // replay finished; live from here
  | { type: "live.text"; thread: string; executionId: string; delta: string }
  | { type: "live.snapshot"; thread: string; executionId: string; text: string }
  | { type: "live.status"; thread: string; executionId: string; text: string }
  // How the machine is doing, never stored: sent when it changes, at most every 2 s (docs/spec/pool.md)
  | { type: "pool.state"; strain: "calm" | "busy" | "strained"; reason: string; deskPercent: number; totalPercent: number; memoryPercent: number; commands: number; cores: Record<string, number> }
  // A compaction is being written for the thread; before: its estimated tokens (docs/spec/compaction.md, decision 5).
  | { type: "compaction.live"; thread: string; state: "running" | "ended"; before: number }
  // A frame a second while the owner watches; null when the browser closes. Never stored, never sent to the model.
  | { type: "live.browser"; thread: string; view: BrowserView | null }
  | { type: "dev.restarting" } // dev mode: desk is draining to restart after a code change
  | { type: "dev.failed" }; // dev mode: desk failed to start after a code change
