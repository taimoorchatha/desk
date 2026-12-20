// The context package: desk's own right-click menu. It defines the
// context.menu slot that other packages fill, and adds only the items for
// what it finds itself: a selection and a link. See docs/spec/context-menu.md.
import { definePackage } from "../../slots.tsx";
import type { MenuContext, MenuItem } from "./item.ts";
import { contextCommands, contextKeys } from "./keys.ts";
import { ContextMenu } from "./menu.tsx";

// Off https and off localhost the browser has no clipboard API at all.
const noClipboard = () => (navigator.clipboard ? null : "The browser allows copying only on https or localhost.");

function selectedText(ctx: MenuContext): string {
  return ctx.picked.target.kind === "selection" ? ctx.picked.target.text : "";
}

function linkHref(ctx: MenuContext): string {
  return ctx.picked.target.kind === "link" ? ctx.picked.target.href : "";
}

// Copy returns writeText's promise without awaiting first, so the write
// happens inside the click, where the browser allows it.
const items: MenuItem[] = [
  { on: "selection", id: "context.copy-selection", title: "Copy", group: "copy", disabled: noClipboard, run: (ctx) => navigator.clipboard.writeText(selectedText(ctx)) },
  { on: "link", id: "context.open-link", title: "Open link", group: "open", run: (ctx) => void window.open(linkHref(ctx), "_blank", "noopener,noreferrer") },
  { on: "link", id: "context.copy-link", title: "Copy link address", group: "copy", disabled: noClipboard, run: (ctx) => navigator.clipboard.writeText(linkHref(ctx)) },
];

export const context = definePackage({
  id: "context",
  defines: { "context.menu": { kind: "many", keyedBy: "on" } },
  slots: { "context.menu": items, command: contextCommands, keybinding: contextKeys, status: { render: ContextMenu } },
});
