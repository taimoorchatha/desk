// The Permissions select beside each composer's model and effort pickers. The
// route checks everything again: this only offers, explains, and posts the
// mode the page showed (`from`), so a page that missed a change is refused.
import { useState } from "react";
import type { PermMode } from "../../../types.ts";
import { yoloState } from "../../../yolo/state.ts";
import { postJson } from "../../api.ts";
import { agentOfChat } from "../../models.ts";
import type { ComposerActionProps } from "../../slots.tsx";
import { markExplained, wasExplained, YoloDialog } from "./dialog.tsx";
import { useYoloInfo, type YoloInfo } from "./info.ts";
import "./yolo.css";

const LABELS: Record<PermMode, string> = { default: "Ask as usual", yolo: "YOLO", yolo_network: "YOLO + network" };
const MODES = Object.keys(LABELS) as PermMode[];

function whyNot(info: YoloInfo, mode: PermMode): string | undefined {
  if (mode === "default") return undefined;
  const { setting } = info;
  if (!setting) return "Checking whether YOLO is available";
  if (!setting.available) return setting.reason ?? "YOLO is turned off";
  if (info.folderReason) return info.folderReason;
  if (mode === "yolo_network" && setting.network === false) return "YOLO + network is turned off in permissions.json";
  return undefined;
}

// An agent's chat has YOLO too: its asks go through desk's rules, and its cap
// counts turns, since it reports no tokens (docs/spec/acp.md, decision 4).
export function YoloPicker(props: ComposerActionProps) {
  return <YoloModes {...props} />;
}

function YoloModes({ thread, events }: ComposerActionProps) {
  const info = useYoloInfo(thread);
  // The mode waiting for the owner to read the explanation, with the mode the
  // page showed when it was picked: desk may turn YOLO off while they read, and
  // a choice made before that mustn't start a fresh session.
  const [asking, setAsking] = useState<{ mode: PermMode; from: PermMode } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = yoloState(events);

  async function change(mode: PermMode, from: PermMode) {
    setAsking(null);
    setError(null);
    try {
      await postJson(`/api/threads/${thread}/yolo`, mode === "default" ? { mode } : { mode, from });
    } catch (err) {
      setError(String(err));
    }
  }

  function choose(mode: PermMode) {
    if (mode !== "default" && !wasExplained(mode)) return setAsking({ mode, from: now.mode });
    void change(mode, now.mode);
  }

  function accept(choice: { mode: PermMode; from: PermMode }) {
    markExplained(choice.mode);
    void change(choice.mode, choice.from);
  }

  // Not disabled while a reply runs: YOLO never enters the request.
  return (
    <span className="pickers">
      <select aria-label="Permissions" value={now.mode} onChange={(e) => choose(e.target.value as PermMode)}>
        {MODES.map((mode) => (
          <option key={mode} value={mode} disabled={whyNot(info, mode) !== undefined} title={whyNot(info, mode)}>
            {LABELS[mode]}
          </option>
        ))}
      </select>
      {asking && info.setting && <YoloDialog mode={asking.mode} setting={info.setting} onAgent={agentOfChat(events) !== undefined} onAccept={() => accept(asking)} onCancel={() => setAsking(null)} />}
      {error && <span className="error">{error}</span>}
    </span>
  );
}
