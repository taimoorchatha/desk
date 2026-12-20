// The branch buttons under a message, as the right-click menu lists them.
// Each item presses the same button through requestBranch, so the files form
// and a refusal show under the message as they do for a click.
import type { StoredEvent } from "../../../types.ts";
import type { MenuContext, MenuItem } from "../context/item.ts";
import { branchKinds, requestBranch, type How } from "./actions.tsx";

function messageOf(ctx: MenuContext): StoredEvent | undefined {
  const { target } = ctx.picked;
  if (target.kind !== "message") return undefined;
  return ctx.store.viewOf(ctx.thread).find((each) => each.id === target.event);
}

function branchItem(id: string, title: string, how: How, applies: (kinds: ReturnType<typeof branchKinds>) => boolean): MenuItem {
  return {
    on: "message",
    id: `branches.${id}`,
    title,
    group: "branch",
    hidden: (ctx) => {
      const message = messageOf(ctx);
      return !message || !applies(branchKinds(ctx.store, ctx.thread, message));
    },
    run: (ctx) => requestBranch(ctx.picked.element, messageOf(ctx)!.id, how),
  };
}

export const branchMenuItems: MenuItem[] = [
  branchItem("from-here", "Branch from here", "after", (kinds) => kinds.isReply),
  branchItem("retry", "Retry in new branch", "after", (kinds) => kinds.isOwnersMessage),
  branchItem("edit", "Edit in new branch", "edit", (kinds) => kinds.isOwnersMessage),
];
