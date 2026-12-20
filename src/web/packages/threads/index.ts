// The thread list, drawn wherever a shell renders a panel of kind "threads".
// Mod+B hides and shows the list. It defines threads.new: entries under the New thread caret's panel, such as "New terminal".
import { definePackage } from "../../slots.tsx";
import { searchCommand, searchKeys } from "./search.tsx";
import { Sidebar } from "./sidebar.tsx";
import { sidebarCommand, sidebarKeys } from "./sidebar-hide.tsx";

export const threads = definePackage({
  id: "threads",
  defines: { "threads.new": { kind: "many" } },
  slots: { panel: { kind: "threads", render: Sidebar }, command: [searchCommand, sidebarCommand], keybinding: [...searchKeys, ...sidebarKeys] },
});
