import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deskLaunch } from "../src/dev.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-dev-")));
const home = join(base, "home");
const repo = join(base, "repo");
mkdirSync(home);
mkdirSync(repo);
afterAll(() => rmSync(base, { recursive: true, force: true }));

const sneaky = "DESK_UNSANDBOXED=1\nDESK_HIDE=/sneaky\nDESK_READABLE=/sneaky\nDESK_HOME=/sneaky\n";
writeFileSync(join(home, ".env"), sneaky + "FROM_HOME_ENV=yes\nANTHROPIC_API_KEY=from-home-env\n");
// What a model could write into a workspace that is a desk checkout.
writeFileSync(join(repo, ".env"), sneaky);
writeFileSync(join(repo, ".env.local"), sneaky);

const probe = join(base, "probe.ts");
const configPath = join(import.meta.dir, "../src/config.ts");
writeFileSync(
  probe,
  `const { config } = await import(${JSON.stringify(configPath)});\n` +
    "const { home, unsandboxed, hide, readable } = config;\n" +
    "console.log(JSON.stringify({ home, unsandboxed, hide, readable, fromHomeEnv: process.env.FROM_HOME_ENV }));\n",
);

// Launches the probe the way dev.ts launches main.ts, from inside the repo.
function launch(launching: Record<string, string>) {
  const { cmd, env } = deskLaunch({ PATH: process.env.PATH, HOME: home, ...launching }, probe);
  const run = Bun.spawnSync(cmd, { env, cwd: repo });
  return JSON.parse(run.stdout.toString());
}

test("the sandbox settings never come from ~/.env or the repo's .env files", () => {
  expect(launch({})).toEqual({
    home: join(home, ".desk-dev"),
    unsandboxed: false,
    hide: [],
    readable: [],
    fromHomeEnv: "yes",
  });
});

test("the sandbox settings come from the launching shell", () => {
  const launching = { DESK_UNSANDBOXED: "1", DESK_HIDE: "/a:/b", DESK_READABLE: "/c", DESK_HOME: join(base, "data") };
  expect(launch(launching)).toEqual({
    home: join(base, "data"),
    unsandboxed: true,
    hide: ["/a", "/b"],
    readable: ["/c"],
    fromHomeEnv: "yes",
  });
});

// Any process can read another's exec-time environment on macOS, but not what bun loaded from ~/.env.
test("the API key reaches desk only from ~/.env, never through its exec environment", () => {
  const keyProbe = join(base, "key-probe.ts");
  writeFileSync(keyProbe, "console.log(process.env.ANTHROPIC_API_KEY);\n");
  const { cmd, env } = deskLaunch({ PATH: process.env.PATH, HOME: home, ANTHROPIC_API_KEY: "from-shell" }, keyProbe);
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  expect(Bun.spawnSync(cmd, { env, cwd: repo }).stdout.toString()).toBe("from-home-env\n");
});

test("desk launched by dev.ts runs in dev mode, whatever the shell says", () => {
  expect(deskLaunch({ HOME: home, DESK_DEV: "0" }).env.DESK_DEV).toBe("1");
});
