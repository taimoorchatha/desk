import type { FeatureNote } from "../../../awareness/notes.ts";

export const branchesNote: FeatureNote = {
  package: "branches",
  topic: "branches",
  line: "Branches: copies of a chat forked from any message (Branch from here, Edit or Retry in new branch).",
  help:
    "A branch is a child chat that keeps this chat's history up to the message it forked from; the original is never changed. On a reply the owner picks Branch from here; on their own message, Edit in new branch (rewrite it) or Retry in new branch (answer it again). \"Show this chat's branches\" opens the tree, where the owner jumps between branches; \"Go to the parent branch\" goes up. A branch can also rewind the files to where it forked. You can't fork a chat yourself: when the owner wants to try another approach or keep a tangent apart, tell them which message to branch from.",
};
