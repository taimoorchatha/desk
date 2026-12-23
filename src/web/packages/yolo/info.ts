// What the picker and the badge ask desk before showing YOLO: whether it is on
// offer at all (GET /api/yolo) and whether this chat's folder allows it
// (GET /api/threads/:id/yolo). The server decides; this only reads.
import { useEffect, useState } from "react";
import { deskFetch } from "../../api.ts";
import { useStore, useWorkspace } from "../../store.ts";

export type YoloSetting = {
  available: boolean;
  reason?: string;
  network?: boolean;
  capTokens?: number;
  capTurns?: number;
  offAfterClosedMinutes?: number;
  riskCheck?: boolean;
};
export type YoloInfo = { setting: YoloSetting | null; folderReason?: string; inOwnSource?: boolean };

async function getJson(path: string): Promise<any> {
  const res = await deskFetch(path).catch(() => null);
  return res?.ok ? res.json() : null;
}

// Read again when the chat moves folders, which changes what its folder allows.
export function useYoloInfo(thread: string): YoloInfo {
  const store = useStore();
  const workspace = useWorkspace(store, thread);
  const [info, setInfo] = useState<YoloInfo>({ setting: null });
  useEffect(() => {
    let stale = false;
    void Promise.all([getJson("/api/yolo"), getJson(`/api/threads/${thread}/yolo`)]).then(([setting, folder]) => {
      if (!stale && setting) setInfo({ setting, folderReason: folder?.reason, inOwnSource: folder?.inOwnSource });
    });
    return () => {
      stale = true;
    };
  }, [thread, workspace]);
  return info;
}

// "340k of 2.0M tokens", or an agent chat's "12 of 200 turns".
export function capText(spent: number, cap: number, unit?: "turns"): string {
  if (unit === "turns") return `${spent} of ${cap} turns`;
  return `${formatTokens(spent)} of ${formatTokens(cap)} tokens`;
}

// 340k, 2.0M, 2.03M: the badge and the notices show tokens, not dollars.
export function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}k`;
  const millions = String(Math.round(tokens / 10_000) / 100);
  return millions.includes(".") ? `${millions}M` : `${millions}.0M`;
}
