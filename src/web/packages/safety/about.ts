import type { FeatureNote } from "../../../awareness/notes.ts";

export const rewindNote: FeatureNote = {
  package: "rewind",
  topic: "rewind",
  line: "Rewind: desk snapshots the folder before each step that may change files, so the owner can undo it.",
  help:
    "Before each step whose tools may change files, desk takes a checkpoint of the chat's folder. On any such step the owner can pick \"Rewind files to before this step\": the files go back, a note tells you which, and the rewind itself can be undone. Files desk couldn't read are left out of a checkpoint, and a step whose snapshot failed says so. After a rewind, read files again before editing them.",
};

export const approvalsNote: FeatureNote = {
  package: "approvals",
  topic: "approvals",
  line: "Approvals: some calls wait for the owner on a card (Allow once, Always for this thread, Deny).",
  help:
    "Most reads, edits inside the folder and sandboxed commands run without asking. A command that wants the network, a tool desk's rules don't name (desk_help is one, until the owner adds a rule for it), a move to another folder, a message to a chat in another folder, and anything the owner's rules in permissions.json say to ask about wait for the owner on a card. The owner picks Allow once (or Allow for this command), Always for this thread, or Deny; a denied call ends with \"The owner denied this.\" Unless the owner started desk without its sandbox, commands run in an OS sandbox that keeps them in the folder and off protected files. Only the owner can change these rules.",
};
