// The real agent tests run desk with its data in a temp folder, never in
// ~/.desk or ~/.desk-dev. desk's config reads DESK_HOME once, when it is first
// imported, so real-agent.ts imports this file before anything of desk's.
// Without one of the opt-in flags it changes nothing, so the rest of the
// suite, which shares this process, keeps its own DESK_HOME.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const flags = ["DESK_REAL_KIRO_TEST", "DESK_REAL_CODEX_TEST", "DESK_REAL_CLAUDE_TEST"];
const wantsRealAgent = flags.some((flag) => process.env[flag] === "1");
if (wantsRealAgent) process.env.DESK_HOME = realpathSync(mkdtempSync(join(tmpdir(), "desk-real-agent-home-")));
