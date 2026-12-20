// Branches in the chat: start one from any message or reply.
import { definePackage } from "../../slots.tsx";
import { BranchActions } from "./actions.tsx";
import { BranchBar, treeCommand } from "./bar.tsx";
import { branchCommands, branchKeys } from "./keys.ts";
import { BranchMark } from "./mark.tsx";
import { branchMenuItems } from "./menu.ts";
import { slashCommands, slashKeys } from "./slash.ts";
import { BranchSwitcher } from "./switcher.tsx";
import "./branches.css";

export const branches = definePackage({ id: "branches", slots: {
    "event.action": [{ render: BranchActions }, { render: BranchSwitcher }],
    "chat.header": { render: BranchBar },
    "thread.mark": { render: BranchMark },
    "context.menu": branchMenuItems,
    command: [treeCommand, ...branchCommands, ...slashCommands],
    keybinding: [{ keys: "Alt+B", command: treeCommand.id, inInputs: true, winsOnMac: true }, ...branchKeys, ...slashKeys],
  }, });
