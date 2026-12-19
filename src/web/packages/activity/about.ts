import type { FeatureNote } from "../../../awareness/notes.ts";

export const activityNote: FeatureNote = {
  package: "activity",
  topic: "activity",
  line: "Activity: what every chat is doing, tokens and estimated cost, and the machine's load.",
  help:
    "Open Activity (in the Mod+K palette) shows the chats that are running, tokens and estimated cost today and this month with the month's pace, rate limits, and the machine's cores and memory. Each reply also shows its tokens in, cached and out under it. Costs are estimates from desk's price tables; a model with no price shows tokens only.",
};
