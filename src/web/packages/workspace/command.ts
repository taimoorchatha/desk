// "/workspace <folder>" in the composer: the header's move, typed.
import type { Command, CommandContext } from "../../slots.tsx";
import { moveChat } from "./header.tsx";

async function run({ store, thread }: CommandContext, args: string): Promise<string | void> {
  const workspace = store.get().threads.get(thread)?.workspace;
  const folder = args.trim();
  if (folder === "" && workspace) return `This chat works in ${workspace}. Type /workspace <folder> to move it.`;
  // From the folder the header shows, as the panel posts. A thread with none
  // gets the server's words for why it can't move.
  await moveChat(thread, folder || ".", workspace ?? "");
}

export const moveCommand: Command = { id: "workspace.move", title: "Move this chat to another folder", slash: "workspace", run };
