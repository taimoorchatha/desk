import type { FeatureNote } from "../../../awareness/notes.ts";

export const foldersNote: FeatureNote = {
  package: "workspace",
  tools: ["change_workspace"],
  topic: "folders",
  line: "Folders: a chat works in one folder; /workspace or change_workspace moves it, if the owner allows.",
  help:
    "Your file tools and commands work inside this chat's folder. The owner moves the chat with /workspace (Move this chat to another folder) or the folder in the chat's header; you can ask with change_workspace, which always shows the owner a card. After a move, desk adds a note, the chat's \"always\" answers stop applying, and YOLO turns off. Only the owner's own messages can move a chat.",
};
