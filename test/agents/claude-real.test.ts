// Claude Agent, for real (docs/spec/acp.md, decision 11): the owner's own
// claude-agent-acp running their own unmodified claude, signed in with
// `claude` then `/login`, for their own use only. Through desk's reply loop
// and sandbox; test/agents/real-agent.ts says what it checks and what it
// never reads. The report settles decision 5's first guess at Claude's
// writable folders, and its denials show whether a sign-in refresh or
// ~/.claude.json needed a write. To run it:
//   DESK_REAL_CLAUDE_TEST=1 bun test test/agents/claude-real.test.ts
import { realAgentTests } from "./real-agent.ts";

realAgentTests("claude-code", "DESK_REAL_CLAUDE_TEST");
