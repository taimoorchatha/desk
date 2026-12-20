// Kiro, for real (docs/spec/acp.md, decision 11): the owner's own kiro-cli,
// signed in with `kiro-cli login`, through desk's reply loop and sandbox.
// test/agents/real-agent.ts says what it checks and what it never reads.
// Kiro's #52 run found its folder list, and this run checks that list still
// holds and keeps the shell folder read-only. To run it:
//   DESK_REAL_KIRO_TEST=1 bun test test/agents/kiro-real.test.ts
// DESK_KIRO_CLI names the real kiro-cli when PATH has only the toolbox's shim.
import { realAgentTests } from "./real-agent.ts";

realAgentTests("kiro", "DESK_REAL_KIRO_TEST");
