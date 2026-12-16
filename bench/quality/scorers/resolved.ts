import type { Scorer } from "../score.ts";

export const resolved: Scorer = (_task, _before, after) => ({ name: "resolved", value: after.resolved ? 1 : 0, flag: after.resolved ? undefined : "a hidden test fails" });
