// The registered scorers. A new metric, or a language's own, is a file here and a line in this list.
import type { Scorer } from "../score.ts";
import { churn } from "./churn.ts";
import { houseRules } from "./house-rules.ts";
import { leftovers } from "./leftovers.ts";
import { mutation } from "./mutation.ts";
import { resolved } from "./resolved.ts";
import { scope } from "./scope.ts";
import { size } from "./size.ts";
import { types } from "./types.ts";

export const scorers: Scorer[] = [resolved, scope, size, types, churn, leftovers, houseRules, mutation];
