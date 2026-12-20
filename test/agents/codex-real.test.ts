// Codex, for real (docs/spec/acp.md, decision 11): the owner's own codex-acp
// and codex, signed in with `codex login`, through desk's reply loop and
// sandbox. test/agents/real-agent.ts says what it checks and what it never
// reads. The report settles decision 5's first guess at Codex's writable
// folders; the "command allowed" step's output shows whether Codex's own
// sandbox runs inside desk's (open question 4). To run it:
//   DESK_REAL_CODEX_TEST=1 bun test test/agents/codex-real.test.ts
import { realAgentTests } from "./real-agent.ts";

realAgentTests("codex", "DESK_REAL_CODEX_TEST");
