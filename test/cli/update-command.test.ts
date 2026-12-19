import { afterAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { HELP, parseArgs } from "../../src/cli/args.ts";
import { runDesk, tempHome } from "./run.ts";

const { base, env } = tempHome();
afterAll(() => rmSync(base, { recursive: true, force: true }));

test("desk update takes --check or --rollback, and they go with nothing else", () => {
  expect(parseArgs(["update"])).toEqual({ action: "update", update: "update" });
  expect(parseArgs(["update", "--check"])).toEqual({ action: "update", update: "check" });
  expect(parseArgs(["--rollback", "update"])).toEqual({ action: "update", update: "rollback" });
  expect(parseArgs(["update", "--check", "--rollback"])).toBe("give --check or --rollback, not both");
  expect(parseArgs(["doctor", "--check"])).toBe("--check goes only with update");
  expect(parseArgs(["--rollback"])).toBe("--rollback goes only with update");
  expect(parseArgs(["update", "link"])).toBe("give one command at a time, not both update and link");
  expect(HELP).toContain("--rollback: put desk.previous back");
});

test("desk update from a source checkout refuses, says to git pull, and contacts nothing", () => {
  // A fake server address that answers nothing, so any contact would fail differently.
  const run = runDesk(["update"], { ...env, DESK_DEV: "1", DESK_UPDATE_FAKE: "http://127.0.0.1:9" });
  expect(run.code).toBe(1);
  expect(run.stdout).toBe("desk: this desk runs from a source checkout; update it with `git pull`\n");
});
