import type { FeatureNote } from "../../../awareness/notes.ts";

export const longChatsNote: FeatureNote = {
  package: "compaction",
  topic: "long chats",
  line: "Long chats: desk compacts near the window, or on /compact.",
  help:
    "The meter at the right of the composer shows how full this chat's context is, from the last reply. /compact (or Compact now in the meter's menu) replaces everything up to the newest request with a summary; the last reply and what follows stay word for word. /compact 40% condenses only the oldest 40% of the conversation and keeps the rest word for word; text after the share is a focus, such as /compact keep every file path. The system prompt and tools are never condensed. A divider marks each compaction and opens to the summary; its actions are Undo compaction (the chat sends its full history again), Branch from before (a branch with the full history) and Copy. A failed compaction shows a row with Try again. Desk also compacts on its own, before a step, once the chat reaches 80% of its model's window (never above 400,000 tokens), even in the middle of a run of tool calls; the divider then says auto. Each compaction is billed like a reply and counts toward YOLO's cap. After the owner undoes a compaction, desk doesn't compact on its own again until the owner compacts. The owner changes this in settings.json's compaction block: auto (false turns it off), at (the share of the window), maxTokens, pauseAfterUndo, and windows, for a model whose window desk can't learn (without one, desk never compacts that chat on its own). You can't compact a chat yourself: if the context keeps refilling, tell the owner they can type /compact with a focus or continue in a new chat.",
};
