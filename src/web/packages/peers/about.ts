import type { FeatureNote } from "../../../awareness/notes.ts";

export const otherChatsNote: FeatureNote = {
  package: "peers",
  tools: ["list_chats", "send_to_chat", "ask_chat", "read_message"],
  topic: "other chats",
  line: "Other chats: your chat tools find the owner's other chats and reach them.",
  help:
    "Those of these tools the owner left on are in your tool list. list_chats finds the owner's chats in this folder (all: every chat, after the owner allows it). send_to_chat leaves a message in another chat; ask_chat asks it a question, and its answer arrives later as a message of its own. read_message reads a message another chat sent you. A message to a chat in another folder asks the owner first, unless the two chats are paired. Work started by another chat's message asks before anything but a read. Chats also claim the files they write, so two chats don't edit one file at once.",
};
