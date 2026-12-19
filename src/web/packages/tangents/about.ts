import type { FeatureNote } from "../../../awareness/notes.ts";

export const sideQuestionsNote: FeatureNote = {
  package: "tangents",
  topic: "side questions",
  line: "Side questions: /btw asks on the side and /subtask works on the side, without adding to this chat.",
  help:
    "/btw <question> (Ask on the side) answers in a side panel: it sees this chat so far, has no tools, and adds nothing to this chat's history. The owner can ask follow-ups, dismiss it, or continue it as a branch. /subtask <task> (Work on the side) is a branch with tools that works in the background; From an answered side question, Run as a subtask turns it into one. The owner chooses when a subtask's result comes back to the main chat.",
};
