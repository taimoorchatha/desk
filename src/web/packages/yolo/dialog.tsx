// What the owner is told the first time each YOLO mode is chosen in this
// browser. The words are fixed by docs/spec/yolo.md; only the numbers come
// from the owner's settings.
import type { PermMode } from "../../../types.ts";
import { formatTokens, type YoloSetting } from "./info.ts";

const EXPLAINED_KEY = "desk.yolo.explained";

// Tests and other pages without a browser have no localStorage: then every choice explains.
export function wasExplained(mode: PermMode): boolean {
  if (typeof localStorage === "undefined") return false;
  return (localStorage.getItem(EXPLAINED_KEY) ?? "").split(",").includes(mode);
}

export function markExplained(mode: PermMode): void {
  if (typeof localStorage === "undefined") return;
  const seen = (localStorage.getItem(EXPLAINED_KEY) ?? "").split(",").filter(Boolean);
  localStorage.setItem(EXPLAINED_KEY, [...seen, mode].join(","));
}

// onAgent: the chat runs on an agent, whose cap counts turns.
type DialogProps = { mode: PermMode; setting: YoloSetting; onAgent?: boolean; onAccept: () => void; onCancel: () => void };

export function YoloDialog({ mode, setting, onAgent, onAccept, onCancel }: DialogProps) {
  const cap = onAgent ? `${setting.capTurns ?? 200} turns` : `${formatTokens(setting.capTokens ?? 2_000_000)} tokens`;
  const minutes = setting.offAfterClosedMinutes ?? 10;
  return (
    <div className="confirm yolo-dialog" role="dialog" aria-label="YOLO in this chat">
      <p><strong>YOLO in this chat.</strong> desk stops asking before work inside this chat's folder.</p>
      <p>
        <strong>Still true:</strong> commands run in the sandbox: they can't read most of your home folder or desk's data, or write outside this folder
        or to protected files. Your deny rules still refuse. Network stays off unless you chose YOLO + network. These still ask: moving the chat to
        another folder, messaging chats in other folders you haven't paired, work another chat asked for, and what the risk check flags (wide
        deletes, changes to files checkpoints don't keep (nested repos, .git, .env files, folders like node_modules or build) and git history, pushes, deploys, uploads, new packages).
      </p>
      <p>
        <strong>It ends</strong> at {cap}, when the disk runs low, or {minutes} minutes after you close this chat, unless you pin it.
      </p>
      <p>
        <strong>Rewind undoes file changes step by step,</strong> but not <code>.env</code> files or folders a build or install makes again (like <code>node_modules</code> or <code>target</code>), not
        this folder's own git history, and nothing sent over the network.
      </p>
      <p>
        <strong>Before you run this project's own scripts, hooks or <code>git commit</code> yourself,</strong> look at what changed: they run
        outside the sandbox. If this folder syncs (iCloud Drive, Dropbox and the like), whatever is written here leaves your machine, network or not.
      </p>
      {mode === "yolo_network" && (
        <p>
          Commands can reach the internet without asking. Anything they can read can be sent out: this folder, toolchain folders that may hold tokens
          (like <code>~/.cargo</code>), and drives outside your home. Any chat that writes to this folder can try to steer this one. Pushes, deploys
          and installs can't be rewound.
        </p>
      )}
      <div className="confirm-actions">
        <button onClick={onAccept}>Turn on</button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
