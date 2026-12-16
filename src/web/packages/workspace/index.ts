// Changing the folder a chat works in (docs/spec/workspace-change.md). It
// only reads events and calls the routes in src/http/workspace.ts.
import { definePackage } from "../../slots.tsx";
import { moveCommand } from "./command.ts";
import { FolderHeader } from "./header.tsx";
import { WorkspaceChanged } from "./notice.tsx";

export const workspace = definePackage({
  id: "workspace",
  slots: {
    command: moveCommand,
    "chat.header": { render: FolderHeader },
    "message.renderer": { type: "thread.workspace_changed", render: WorkspaceChanged },
  },
});
