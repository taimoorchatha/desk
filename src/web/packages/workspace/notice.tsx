// The timeline's line where a chat moved to another folder, with Move back.
import { useContext, useState } from "react";
import type { EventData } from "../../../types.ts";
import type { MessageRendererProps } from "../../slots.tsx";
import { TabThreadContext } from "../../store.ts";
import { moveChat } from "./header.tsx";

export function WorkspaceChanged({ event }: MessageRendererProps) {
  const { workspace, previous, by } = event.data as EventData["thread.workspace_changed"];
  const [error, setError] = useState<string | null>(null);
  // An inherited notice is stored in the parent, but the tab's own thread is the one to move back.
  const thread = useContext(TabThreadContext) ?? event.thread;
  const who = by === "owner" ? "by you" : "by the model, with your approval";

  // From the notice's own folder: on an older notice the server refuses,
  // rather than moving the chat from wherever it is now.
  async function moveBack() {
    try {
      await moveChat(thread, previous, workspace);
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  }

  return (
    <div className="msg notice">
      Moved to {workspace} (from {previous}), {who}.{" "}
      <button className="link" onClick={() => void moveBack()}>Move back</button>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
