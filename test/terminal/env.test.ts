import { expect, test } from "bun:test";
import packageJson from "../../package.json";
import { terminalEnv } from "../../src/terminal/env.ts";

const desks = {
  HOME: "/home/owner",
  PATH: "/usr/local/bin:/usr/bin",
  SHELL: "/bin/zsh",
  LC_ALL: "en_GB.UTF-8",
  LC_CTYPE: "UTF-8",
  SSH_AUTH_SOCK: "/tmp/agent.sock",
  DISPLAY: ":0",
  DESK_HOME: "/home/owner/.desk",
  DESK_UNSANDBOXED: "1",
  ANTHROPIC_API_KEY: "sk-ant-secret",
  OPENAI_API_KEY: "sk-secret",
  NODE_OPTIONS: "--require /tmp/x.js",
  BUN_OPTIONS: "--preload /tmp/x.ts",
  CLAUDECODE: "1",
  CLAUDE_CODE_ENTRYPOINT: "cli",
  TERM: "dumb",
};

test("the shell gets the owner's basics and the locale, never desk's settings, keys or Claude Code's markers", () => {
  const env = terminalEnv(desks, "darwin");
  expect(env).toEqual({
    HOME: "/home/owner",
    PATH: "/usr/local/bin:/usr/bin",
    SHELL: "/bin/zsh",
    LC_ALL: "en_GB.UTF-8",
    LC_CTYPE: "UTF-8",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    TERM_PROGRAM: "desk",
    TERM_PROGRAM_VERSION: packageJson.version,
  });
});

test("on Linux the display and session bus come along too", () => {
  const env = terminalEnv({ ...desks, XDG_RUNTIME_DIR: "/run/user/1000" }, "linux");
  expect(env.DISPLAY).toBe(":0");
  expect(env.XDG_RUNTIME_DIR).toBe("/run/user/1000");
  expect(env.DESK_HOME).toBeUndefined();
});
