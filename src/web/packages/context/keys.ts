// Shift+F10 and the menu key open desk's menu on the focused element, as a
// right-click would there. Anywhere desk's menu wouldn't open, `when` says no,
// so the key stays the browser's.
import type { Command, CommandContext, Keybinding } from "../../slots.tsx";
import { menuForKeys, openMenu } from "./menu.tsx";

const OPEN = "context.open";

const opensHere = (ctx: CommandContext, target: EventTarget | null) => menuForKeys(target, ctx) !== null;

export const contextCommands: Command[] = [
  {
    id: OPEN,
    title: "Open the context menu",
    run: async (ctx) => {
      const menu = menuForKeys(document.activeElement, ctx);
      if (menu) openMenu(menu);
    },
  },
];

export const contextKeys: Keybinding[] = [
  { keys: "Shift+F10", command: OPEN, when: opensHere },
  { keys: "ContextMenu", command: OPEN, when: opensHere },
];
