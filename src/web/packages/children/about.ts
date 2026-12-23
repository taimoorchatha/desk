import type { FeatureNote } from "../../../awareness/notes.ts";

export const childChatsNote: FeatureNote = {
  package: "children",
  tools: ["start_chat", "read_chat"],
  topic: "child chats",
  line: "Child chats: you can start a new chat under this one for a separate task, and read its reply.",
  help:
    "start_chat makes a new chat under this one and gives it your task. It sees only the task you write, so put the whole brief in it. It gets this chat's tools, and runs on this chat's model, provider and folder unless you name others. " +
    "By default the call returns the new chat's id at once and the chat works on its own: read its reply later with read_chat (wait: true waits until it is idle). With wait: true, start_chat itself waits and returns the reply. " +
    "To give an idle chat you started its next task, call start_chat with chat set to its id. " +
    "With profile, the new chat runs as an agent profile: a Claude Code agent file from the owner's ~/.claude/agents, or from this folder's .claude/agents once the owner trusts the folder and approves the file, or desk's explore (reads only) or general. It takes the profile's role, tools, model and effort, cut to what this chat has; a profile name desk doesn't know returns the list. " +
    "In this chat's folder or one inside it, desk doesn't ask the owner; a folder outside always asks once. A chat you start can never do more than this one: no looser permissions, no YOLO, and a token budget (500k by default). " +
    "The owner's limits cap how deep chats nest (3 levels), how many one chat starts (20 not archived) and how many run at once in a family (4). Only the owner's own messages can start chats, never another chat's. " +
    "The owner can open a chat you started and talk to it; once they do, it is theirs, and its replies stay there. " +
    "When a chat you started finishes and nothing waits for it, desk adds a note to this chat with its id; read its reply with read_chat.",
};
