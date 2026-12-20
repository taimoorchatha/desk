// The thread list, drawn wherever a shell renders a panel of kind "threads".
// Mod+B hides and shows the list. It defines threads.new: entries under the New thread caret's panel, such as "New terminal".
// It fills context.menu with a chat's Rename…, Archive, Redact title… and Under this chat.
import { definePackage } from "../../slots.tsx";
import { menuItems } from "./menu.ts";
import { searchCommand, searchKeys } from "./search.tsx";
import { Sidebar } from "./sidebar.tsx";
import { sidebarCommand, sidebarKeys } from "./sidebar-hide.tsx";

export const threads = definePackage({
  id: "threads",
  defines: { "threads.new": { kind: "many" } },
  slots: { "context.menu": menuItems, panel: { kind: "threads", render: Sidebar }, command: [searchCommand, sidebarCommand], keybinding: [...searchKeys, ...sidebarKeys] },
});
