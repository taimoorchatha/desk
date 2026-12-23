// The chat package's items for the context menu: Copy and Copy as Markdown on a
// message. Each writes inside the click, with no await before the clipboard,
// or Safari refuses it.
import { replyText } from "../../llm/content.ts";
import type { EventData, StoredEvent } from "../../types.ts";
import type { MenuContext, MenuItem } from "./context/item.ts";

// Off https and off localhost the browser has no clipboard API at all.
const noClipboard = () => (navigator.clipboard ? null : "The browser allows copying only on https or localhost.");

function messageOf(ctx: MenuContext): StoredEvent | undefined {
  if (ctx.picked.target.kind !== "message") return undefined;
  const { thread, event } = ctx.picked.target;
  return ctx.store.viewOf(thread).find((each) => each.id === event);
}

// What the owner reads, as the browser renders it. Markdown's code blocks draw
// a language label and a Copy button above the code, which are no part of it.
// They are hidden while the text is read, not cut from it afterwards, because
// a cut by string would take the first "Copy" in the message, which may be the
// owner's own word.
export function shownText(element: Element): string {
  const body = element.querySelector<HTMLElement>("[data-copy]");
  if (!body) return "";
  const bars = [...body.querySelectorAll<HTMLElement>(".code-bar")];
  for (const bar of bars) bar.style.display = "none";
  const text = body.innerText;
  for (const bar of bars) bar.style.display = "";
  return text;
}

function replyMarkdown(ctx: MenuContext): string {
  const reply = messageOf(ctx);
  if (reply?.type !== "msg.assistant") return "";
  return replyText((reply.data as EventData["msg.assistant"]).content, "\n\n");
}

export const chatMenuItems: MenuItem[] = [
  { on: "message", id: "chat.copy", title: "Copy", group: "copy", disabled: noClipboard, run: (ctx) => navigator.clipboard.writeText(shownText(ctx.picked.element)) },
  // Your own message is plain text already, so Copy says it all.
  {
    on: "message",
    id: "chat.copy-markdown",
    title: "Copy as Markdown",
    group: "copy",
    hidden: (ctx) => messageOf(ctx)?.type !== "msg.assistant",
    disabled: noClipboard,
    run: (ctx) => navigator.clipboard.writeText(replyMarkdown(ctx)),
  },
];
