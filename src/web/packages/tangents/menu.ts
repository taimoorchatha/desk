// Ask on the side, from the right-click menu: about a whole message, or about
// the words selected in one. Both skip a side question's own thread, as the
// branch buttons do, and show the agent-chat refusal in place of the request
// the server would refuse.
import type { EventData } from "../../../types.ts";
import { replyText } from "../../../llm/content.ts";
import type { MenuContext, MenuItem } from "../context/item.ts";
import { agentChatRefusal } from "./agent-chat.ts";
import { QUOTE_MAX } from "./quote.ts";
import { rememberedPick, textRootOf } from "./selection.ts";
import { showPanel } from "./state.ts";

const isSideQuestion = (ctx: MenuContext) => ctx.store.get().threads.get(ctx.thread)?.kind === "btw";

// The words of a message the server accepts a quote of: the owner's own
// message or a reply, as stored.
function quotableText(ctx: MenuContext): string | undefined {
  const { target } = ctx.picked;
  if (target.kind !== "message") return undefined;
  const message = ctx.store.viewOf(ctx.thread).find((each) => each.id === target.event);
  if (message?.type === "msg.assistant") return replyText((message.data as EventData["msg.assistant"]).content);
  const isOwnersMessage = message?.type === "msg.user" && !(message.data as EventData["msg.user"]).from;
  return isOwnersMessage ? (message!.data as EventData["msg.user"]).text : undefined;
}

// The words as the message shows them, which is what the quote's highlight
// looks for, not the markdown it was stored as. Undefined when the mark isn't on the page.
function shownText(mark: Element): string | undefined {
  if (!mark.isConnected) return undefined;
  const message = mark.querySelector(".with-actions");
  return (message && textRootOf(message))?.textContent ?? undefined;
}

const aboutMessage: MenuItem = {
  on: "message",
  id: "tangents.ask-about",
  title: "Ask on the side about this",
  group: "ask",
  hidden: (ctx) => isSideQuestion(ctx) || !quotableText(ctx)?.trim(),
  disabled: (ctx) => agentChatRefusal(ctx.store, ctx.thread) ?? null,
  run: (ctx) => {
    const { target } = ctx.picked;
    if (target.kind !== "message") return;
    const text = (shownText(ctx.picked.element)?.trim() || quotableText(ctx)!.trim()).slice(0, QUOTE_MAX);
    showPanel(ctx.thread, { quote: { event: target.event, text }, focus: true });
  },
};

// Only a selection that starts in the message under the pointer can be asked
// about. The command reads the selection back from the page and quotes the
// message where it starts, so a selection running on from another message
// would quote that one instead of the one the menu shows. Its key shows beside the item.
const aboutSelection: MenuItem = {
  on: "selection",
  id: "tangents.ask-about-selection",
  title: "Ask on the side about the selection",
  group: "ask",
  command: "tangents.selection",
  hidden: (ctx) => {
    const { within } = ctx.picked;
    if (within?.target.kind !== "message" || isSideQuestion(ctx)) return true;
    // The server refuses a quote of a message it doesn't hold, as the item above does.
    if (!quotableText({ ...ctx, picked: within })?.trim()) return true;
    const startedIn = rememberedPick()?.message;
    return !startedIn || !within.element.contains(startedIn);
  },
  disabled: (ctx) => agentChatRefusal(ctx.store, ctx.thread) ?? null,
};

export const tangentMenuItems = [aboutMessage, aboutSelection];
