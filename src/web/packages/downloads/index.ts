// Downloads (#116): the whole chat as Markdown, from a chat's row or the
// palette, and the file a step wrote or edited, from the step. Each goes
// through desk's guarded download route, so what the browser gets is always
// an attachment, never a page. A code block's Download sits on its own bar
// (markdown.tsx), and a diff's on the diff (tools.tsx).
import type { EventData, StoredEvent } from "../../../types.ts";
import { download, downloadPath } from "../../download.tsx";
import { definePackage, type Command } from "../../slots.tsx";
import type { MenuContext, MenuItem } from "../context/item.ts";

const downloadChat = (thread: string) => download(downloadPath(thread));

const WRITES_FILES = new Set(["write_file", "edit_file"]);

// The file a step wrote or edited: the path its diff names, in the tab's
// thread. A change too big to keep a diff of has none, so then it is the path
// the step was given; the route checks that path like any other, and a
// redacted input ({}) names none.
function editedFile(ctx: MenuContext): { thread: string; path: string } | undefined {
  if (ctx.picked.target.kind !== "tool") return undefined;
  const { thread, event } = ctx.picked.target;
  const view = ctx.store.viewOf(thread);
  const started = view.find((each) => each.id === event)?.data as EventData["tool.started"] | undefined;
  if (!started) return undefined;
  const isItsEnd = (each: StoredEvent) => each.type === "tool.ended" && (each.data as EventData["tool.ended"]).callId === started.callId;
  const display = (view.find(isItsEnd)?.data as EventData["tool.ended"] | undefined)?.display;
  if (display?.type === "diff") return { thread, path: display.path };
  if (!WRITES_FILES.has(started.name)) return undefined;
  const path = (started.input as { path?: unknown } | null)?.path;
  return typeof path === "string" && path !== "" ? { thread, path } : undefined;
}

const menuItems: MenuItem[] = [
  { on: "chat", id: "downloads.chat", title: "Download as Markdown", group: "copy", run: (ctx) => downloadChat(ctx.thread) },
  {
    on: "tool",
    id: "downloads.file",
    title: "Download file",
    group: "copy",
    hidden: (ctx) => editedFile(ctx) === undefined,
    run: (ctx) => {
      const { thread, path } = editedFile(ctx)!;
      return download(downloadPath(thread, "file", { path }));
    },
  },
];

const chatCommand: Command = {
  id: "downloads.chat",
  title: "Download this chat as Markdown",
  run: async ({ thread }) => {
    if (!thread) return "Open a chat first.";
    await downloadChat(thread);
  },
};

export const downloads = definePackage({ id: "downloads", slots: { "context.menu": menuItems, command: chatCommand } });
