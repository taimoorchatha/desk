import type { Scorer } from "../score.ts";

// Only errors the input didn't already have count against the run.
export const types: Scorer = (_task, before, after) => {
  const old = new Set(before.typeErrors);
  const added = after.typeErrors.filter((error) => !old.has(error));
  return { name: "types", value: added.length, flag: added.length > 0 ? `new type errors: ${added.join("; ")}` : undefined };
};
