import type { FeatureNote } from "../../../awareness/notes.ts";

export const longChatsNote: FeatureNote = {
  package: "compaction",
  topic: "long chats",
  line: "Long chats: /compact swaps older turns for a summary.",
  help:
    "The meter at the right of the composer shows how full this chat's context is, from the last reply. /compact (or Compact now in the meter's menu) replaces everything up to the newest request with a summary; the last reply and what follows stay word for word. /compact 40% condenses only the oldest 40% of the conversation and keeps the rest word for word; text after the share is a focus, such as /compact keep every file path. The system prompt and tools are never condensed. A divider marks each compaction and opens to the summary; its actions are Undo compaction (the chat sends its full history again), Branch from before (a branch with the full history) and Copy. A failed compaction shows a row with Try again. You can't compact a chat yourself: when the context is nearly full, tell the owner they can type /compact.",
};
