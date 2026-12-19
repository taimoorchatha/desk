import type { FeatureNote } from "../../../awareness/notes.ts";

export const chatsNote: FeatureNote = {
  package: "threads",
  topic: "chats",
  line: "Chats: the owner starts one with New thread, and can rename, archive and search them.",
  help:
    "The sidebar lists the owner's chats. New thread (in the sidebar or the Mod+K palette) starts one with the default model, effort and folder from Settings, or with ones the owner picks. A chat takes its title from the owner's first message; Rename thread and Archive thread are in the Mod+K palette. Mod+Shift+F searches every chat. You can't start a chat yourself: to work on something apart from this chat, suggest a branch or a side question.",
};
