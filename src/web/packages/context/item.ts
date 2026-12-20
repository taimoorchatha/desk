// The `context.menu` slot's contract: the only file a contributing package
// imports. Items are data, never UI, so every menu looks and behaves the same
// and no package can draw into it. See docs/spec/context-menu.md.
import type { CommandContext } from "../../slots.tsx";

export type MenuTarget =
  | { kind: "chat"; thread: string }
  | { kind: "tab"; key: string; leaf: string } // key: a chat's thread, or terminal:<id>
  | { kind: "pane"; leaf: string } // "" when no pane is open
  | { kind: "message"; thread: string; event: string } // thread: the tab's, which may be a branch
  | { kind: "tool"; thread: string; event: string } // event: the step's tool.started
  | { kind: "selection"; text: string }
  | { kind: "link"; href: string };

// element: the marked element, for an item that reads what it shows (Copy).
// within: the marked element around a selection or a link, whose items follow.
export type Picked = { target: MenuTarget; element: Element; within?: Picked };

// thread: the target's thread, or the URL's for a pane or a terminal tab.
export type MenuContext = CommandContext & { picked: Picked };

export type MenuItem = {
  on: MenuTarget["kind"];
  id: string; // "<package>.<what>", unique
  title: string | ((ctx: MenuContext) => string);
  group?: string; // one of GROUPS, or a package's own, listed after them; "other" if absent
  under?: string; // the id of the submenu it sits in
  submenu?: true; // opens the items whose `under` names it
  command?: string; // runs that command, and shows its key
  run?: (ctx: MenuContext, args: string) => Promise<string | void> | string | void;
  ask?: string; // one line to ask for first, as the palette does
  hidden?: (ctx: MenuContext) => boolean; // never applies here
  disabled?: (ctx: MenuContext) => string | null; // applies, but not now: the reason
};

// The groups' order, a separator between each; any other group comes after these.
export const GROUPS = ["open", "new", "branch", "ask", "copy", "edit", "layout", "danger"];
