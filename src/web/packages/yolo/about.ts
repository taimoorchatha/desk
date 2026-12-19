import type { FeatureNote } from "../../../awareness/notes.ts";

export const yoloNote: FeatureNote = {
  package: "yolo",
  topic: "yolo",
  line: "YOLO: the owner can let a chat run without asking, still sandboxed and capped.",
  help:
    "In the mode picker the owner can put a chat in YOLO (or YOLO + network). desk then stops asking about work inside the folder, so a long task runs unwatched. The sandbox, the owner's deny rules and always-ask list, a risk check on commands (unless permissions.json turns it off), a checkpoint before every step and a token cap still hold; work another chat asked for still asks. YOLO ends when the chat is closed for a while (unless pinned), at the cap, on low disk, or when the chat moves folders. \"Rewind files to before YOLO\" undoes it all. Only the owner can turn it on.",
};
