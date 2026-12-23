// Whether a chat's YOLO must end after a step: its spending cap was reached,
// or a disk ran low (docs/spec/yolo.md, "The spending cap"). Nobody watches a
// YOLO chat, so these are its end. This file only says so: ending the
// execution and writing that YOLO is off belong to reply.ts, the one owner
// of reply state.
import type { Database } from "bun:sqlite";
import { statfsSync } from "node:fs";
import { config } from "../config.ts";
import { YOLO_DEFAULTS, type YoloSetting } from "../permissions/rules.ts";
import { threadMode } from "../store/events.ts";

const GB = 1024 ** 3;

// `error` is what the execution ends with: it tells the owner how to go on.
export type YoloEnd = { by: "cap" | "disk"; error: string };

// setting is the owner's yolo section, desk's defaults without it. freeBytes
// is the space left on the disk that holds a folder; tests give a fake.
export type CapDeps = { db: Database; setting?: () => YoloSetting; freeBytes?: (folder: string) => number };

function freeBytesOn(folder: string): number {
  try {
    const disk = statfsSync(folder);
    return disk.bavail * disk.bsize;
  } catch {
    // A folder that is gone has no disk to fill, and the next step says so.
    return Infinity;
  }
}

// 30000 is "30k" and 2030000 is "2.0M", as the chat's badge shows them.
function short(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`;
  return String(tokens);
}

// One row and two statfs calls, however long the thread. Threads have no
// parent yet, so each chat is its own root and spends from its own row. The
// row counts every reply in the chat while YOLO is on, work other chats
// asked for included: it is the owner's money either way. reply.ts asks
// after every step, and before a reply's first, for what an earlier reply
// that was cut or failed left unchecked.
export function yoloEndAfterStep(deps: CapDeps, thread: string, workspace: string): YoloEnd | undefined {
  const { mode, cap, spent, unit } = threadMode(deps.db, thread);
  if (mode === "default") return undefined;
  if (spent >= cap) {
    const counted = unit === "turns" ? `${spent} of ${cap} turns` : `${short(spent)} of ${short(cap)} tokens`;
    return { by: "cap", error: `YOLO's spending cap was reached (${counted}), so YOLO is off. Send a message to go on.` };
  }
  // A step can fill the disk, and a full disk fails the event log's writes,
  // which is worse than a stopped run: so both the chat's folder and desk's
  // own data folder are checked.
  const { minFreeGB } = deps.setting?.() ?? YOLO_DEFAULTS;
  const freeBytes = deps.freeBytes ?? freeBytesOn;
  const isLow = [workspace, config.home].some((folder) => freeBytes(folder) < minFreeGB * GB);
  if (isLow) return { by: "disk", error: `YOLO is off: less than ${minFreeGB} GB is free on the disk. Send a message to go on.` };
  return undefined;
}
