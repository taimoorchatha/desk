import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deskLaunch, exportedSecretsWarning } from "../src/dev.ts";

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

test("desk starts with only the allow-listed names from the launching shell", () => {
  const passed = {
    PATH: "/bin",
    HOME: home,
    USER: "owner",
    SHELL: "/bin/zsh",
    LANG: "en_GB.UTF-8",
    LC_CTYPE: "UTF-8",
    TERM: "xterm-256color",
    TMPDIR: "/tmp/owner",
    DESK_PORT: "4999",
  };
  const dropped = { STRIPE_SECRET: "sk_live_fake", NPM_TOKEN: "npm_fake", X_API_KEY: "x_fake", EDITOR: "vim" };
  expect(deskLaunch({ ...passed, ...dropped }).env).toEqual({
    ...passed,
    DESK_UNSANDBOXED: "",
    DESK_HIDE: "",
    DESK_READABLE: "",
    DESK_HOME: join(home, ".desk-dev"),
    DESK_DEV: "1",
  });
});

test("desk keeps the names the Anthropic SDK reads to find an `ant auth login` profile", () => {
  const profile = {
    XDG_CONFIG_HOME: join(home, ".config"),
    ANTHROPIC_CONFIG_DIR: join(home, ".config", "anthropic"),
    ANTHROPIC_PROFILE: "work",
    ANTHROPIC_BASE_URL: "https://api.example.test",
  };
  const { env } = deskLaunch({ PATH: "/bin", HOME: home, ...profile, ANTHROPIC_API_KEY: "from-shell" });
  expect(env).toMatchObject(profile);
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();
});

test("the start-up warning names each exported secret and never shows its value", () => {
  const launching = { PATH: "/bin", STRIPE_SECRET: "sk_live_fake", NPM_TOKEN: "npm_fake", ANTHROPIC_API_KEY: "ant_fake" };
  const warning = exportedSecretsWarning(launching) ?? "";
  expect(warning).toContain("STRIPE_SECRET, NPM_TOKEN, ANTHROPIC_API_KEY");
  expect(warning).not.toContain("PATH");
  for (const value of Object.values(launching)) expect(warning).not.toContain(value);
});

test("no secret names, no warning", () => {
  expect(exportedSecretsWarning({ PATH: "/bin", HOME: home, KEYBOARD: "uk" })).toBeUndefined();
});
