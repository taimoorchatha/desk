// The owner's limits: defaults with no file, the owner's numbers from
// permissions.json `limits`, and the defaults plus a reason when it's broken.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LIMITS, loadLimits } from "../../src/permissions/limits.ts";
import { loadRules } from "../../src/permissions/rules.ts";

let home: string;
let file: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "desk-limits-"));
  file = join(home, "permissions.json");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const write = (content: unknown) => writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));

test("with no file, every v0.1 limit has the value desk ships with", () => {
  expect(loadLimits(file)).toEqual({
    limits: {
      peers: { maxWaiting: 10, maxHops: 3, maxPerOrigin: 20 },
      replySteps: 100,
      branches: { maxDepth: 16 },
      btw: { maxAtOnce: 2, maxSteps: 3 },
      children: { maxDepth: 3, maxPerChat: 20, maxLive: 4, budgetTokens: 500_000, autoContinuesPerHour: 3, triageTokens: 4000 },
    },
  });
});

test("a file without a limits section gives the defaults and no problem", () => {
  write({ rules: [{ tool: "run_command", effect: "deny" }] });
  expect(loadLimits(file)).toEqual({ limits: DEFAULT_LIMITS });
});

test("the owner's numbers replace only the limits they name", () => {
  write({ rules: [], limits: { peers: { maxHops: 5 }, replySteps: 250, btw: { maxSteps: 1 } } });
  const { limits, problem } = loadLimits(file);
  expect(problem).toBeUndefined();
  expect(limits).toEqual({
    peers: { maxWaiting: 10, maxHops: 5, maxPerOrigin: 20 },
    replySteps: 250,
    branches: { maxDepth: 16 },
    btw: { maxAtOnce: 2, maxSteps: 1 },
    children: DEFAULT_LIMITS.children,
  });
  expect(DEFAULT_LIMITS.peers.maxHops).toBe(3);
});

test("a limits section doesn't stop the rules from loading", () => {
  const deny = { tool: "run_command", match: "rm *", effect: "deny" };
  write({ rules: [deny], limits: { branches: { maxDepth: 32 } } });
  expect(loadRules(file)).toEqual([deny as any]);
  expect(loadLimits(file).limits.branches.maxDepth).toBe(32);
});

test("a broken limits section gives the defaults and says what is wrong", () => {
  const broken: unknown[] = [
    { replySteps: "many" },
    { replySteps: 0 },
    { replySteps: 2.5 },
    { peers: { maxHops: -1 } },
    { peers: { maxHop: 9 } },
    { replyStep: 500 },
    { btw: [] },
    "all of them",
  ];
  for (const limits of broken) {
    write({ rules: [], limits });
    const loaded = loadLimits(file);
    expect(loaded.limits).toEqual(DEFAULT_LIMITS);
    expect(loaded.problem).toContain(file);
  }
  expect(loadLimits(file).problem).toContain("limits");
  write({ rules: [], limits: { replyStep: 500 } });
  expect(loadLimits(file).problem).toContain("replyStep");
});

// Half a section is never applied: the owner fixes the typo and gets all of it.
test("one wrong limit leaves the right ones beside it at their defaults too", () => {
  write({ rules: [], limits: { peers: { maxWaiting: 99 }, replySteps: 0 } });
  expect(loadLimits(file).limits.peers.maxWaiting).toBe(10);
});

test("a file that isn't JSON, or isn't an object, gives the defaults and a problem", () => {
  write("{ broken");
  expect(loadLimits(file)).toMatchObject({ limits: DEFAULT_LIMITS });
  expect(loadLimits(file).problem).toContain("not valid JSON");
  write("[1, 2]");
  expect(loadLimits(file).limits).toEqual(DEFAULT_LIMITS);
  expect(loadLimits(file).problem).toContain(file);
});

// Every reader shares this module. One that changed what it was given must
// not raise a limit for the next reader, or hide the change from Settings.
test("changing the limits a call returned changes nothing for the next call", () => {
  const files: unknown[] = [undefined, "{ broken", { rules: [], limits: { replyStep: 500 } }, { rules: [] }];
  for (const content of files) {
    if (content !== undefined) write(content);
    const { limits } = loadLimits(file);
    limits.replySteps = 5000;
    limits.peers.maxHops = 99;
    limits.branches.maxDepth = 99;
    limits.btw.maxSteps = 99;
    limits.children.budgetTokens = 99_000_000;
    expect(loadLimits(file).limits).toEqual({
      peers: { maxWaiting: 10, maxHops: 3, maxPerOrigin: 20 },
      replySteps: 100,
      branches: { maxDepth: 16 },
      btw: { maxAtOnce: 2, maxSteps: 3 },
      children: { maxDepth: 3, maxPerChat: 20, maxLive: 4, budgetTokens: 500_000, autoContinuesPerHour: 3, triageTokens: 4000 },
    });
  }
});

test("the built-in limits can't be changed by code that imports them", () => {
  expect(() => { DEFAULT_LIMITS.replySteps = 5000; }).toThrow(TypeError);
  expect(() => { DEFAULT_LIMITS.peers.maxHops = 99; }).toThrow(TypeError);
  expect(() => { DEFAULT_LIMITS.branches.maxDepth = 99; }).toThrow(TypeError);
  expect(() => { DEFAULT_LIMITS.btw.maxSteps = 99; }).toThrow(TypeError);
  expect(() => { DEFAULT_LIMITS.children.maxLive = 99; }).toThrow(TypeError);
});

test("the owner's children limits replace only the ones they name", () => {
  write({ rules: [], limits: { children: { maxDepth: 5, triageTokens: 2000 } } });
  const { limits, problem } = loadLimits(file);
  expect(problem).toBeUndefined();
  expect(limits.children).toEqual({ maxDepth: 5, maxPerChat: 20, maxLive: 4, budgetTokens: 500_000, autoContinuesPerHour: 3, triageTokens: 2000 });
});

test("a broken children section gives the defaults and says what is wrong", () => {
  const broken: unknown[] = [{ maxDepth: 0 }, { maxLive: 1.5 }, { budgetTokens: "lots" }, { maxDepht: 9 }, []];
  for (const children of broken) {
    write({ rules: [], limits: { children } });
    const loaded = loadLimits(file);
    expect(loaded.limits).toEqual(DEFAULT_LIMITS);
    expect(loaded.problem).toContain(file);
  }
  write({ rules: [], limits: { children: { maxDepht: 9 } } });
  expect(loadLimits(file).problem).toContain("maxDepht");
});

// RB, TA and TC call loadLimits() with no argument, so they need no new dep.
test("with no argument it reads permissions.json in DESK_HOME", () => {
  write({ rules: [], limits: { replySteps: 7 } });
  const script = `import { loadLimits } from "./src/permissions/limits.ts"; console.log(loadLimits().limits.replySteps);`;
  const env = { PATH: process.env.PATH ?? "", HOME: home, DESK_HOME: home };
  const run = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], { env, cwd: join(import.meta.dir, "../..") });
  expect(run.stderr.toString()).toBe("");
  expect(run.stdout.toString().trim()).toBe("7");
});
