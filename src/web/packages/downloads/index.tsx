// Downloads (#116): the whole chat as Markdown, from a chat's row or the
// palette; the file a step wrote or edited, from the step; a reply's code
// block, from its bar (chat.code-block); and the file a diff names, from the
// diff (tool-timeline.diff). Each goes through desk's guarded download route,
// so what the browser gets is always an attachment, never a page. Turned off,
// every Download goes with it.
import type { EventData, StoredEvent } from "../../../types.ts";
import { download, DownloadButton, downloadPath } from "../../download.tsx";
import { definePackage, type Command } from "../../slots.tsx";
import type { CodeBlockActionProps } from "../chat.tsx";
import type { MenuContext, MenuItem } from "../context/item.ts";
import type { DiffActionProps } from "../tools.tsx";

const downloadChat = (thread: string) => download(downloadPath(thread));

const WRITES_FILES = new Set(["write_file", "edit_file"]);

// The file a step wrote or edited: the path its diff names, in the tab's
// thread. A change too big to keep a diff of has none, so then it is the path
// a finished step was given; the route checks that path like any other, and a
// redacted input ({}) names none.
function editedFile(ctx: MenuContext): { thread: string; path: string } | undefined {
  if (ctx.picked.target.kind !== "tool") return undefined;
  const { thread, event } = ctx.picked.target;
  const view = ctx.store.viewOf(thread);
  const started = view.find((each) => each.id === event)?.data as EventData["tool.started"] | undefined;
  if (!started) return undefined;
  const isItsEnd = (each: StoredEvent) => each.type === "tool.ended" && (each.data as EventData["tool.ended"]).callId === started.callId;
  const ended = view.find(isItsEnd)?.data as EventData["tool.ended"] | undefined;
  if (ended?.display?.type === "diff") return { thread, path: ended.display.path };
  // A step still running, or one that failed, may not have written the file.
  const wroteFile = WRITES_FILES.has(started.name) && ended?.status === "completed";
  if (!wroteFile) return undefined;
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

function CodeBlockDownload({ thread, event, block }: CodeBlockActionProps) {
  return <DownloadButton path={downloadPath(thread, "code", { event, block: String(block) })} />;
}

// The file as it is now in the chat's folder, which may be newer than this edit.
function DiffDownload({ thread, path }: DiffActionProps) {
  return <DownloadButton path={downloadPath(thread, "file", { path })} />;
}

export const downloads = definePackage({
  id: "downloads",
  slots: {
    "context.menu": menuItems,
    command: chatCommand,
    "chat.code-block": { render: CodeBlockDownload },
    "tool-timeline.diff": { render: DiffDownload },
  },
});
