// Every code check, in one list. Command checks are data instead
// (definitions.ts and quality.json). No list of desk's registers the quality
// package yet (docs/spec/v0.1-plan.md, decision 7), so nothing runs these.
import type { QualityCheck } from "./check.ts";
import { houseRules } from "./house-rules.ts";

export const qualityChecks: QualityCheck[] = [houseRules];
