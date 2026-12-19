// The environment the owner's shell starts with in a terminal
// (docs/spec/terminal.md, decision 2). desk's own environment may hold what Bun
// loaded from a .env (a model key, DESK_* settings) and, when desk was started
// from Claude Code, CLAUDECODE and CLAUDE_CODE_*, which would make a nested
// `claude` think it is a subprocess. So only named variables are copied; the
// login shell then builds the owner's usual environment from their dotfiles.
// smallEnv is for programs desk runs; this is for the owner's own shell.
import packageJson from "../../package.json";

const COPIED = ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "TZ", "TMPDIR", "SSH_AUTH_SOCK"];
// Secret stores and credential helpers on Linux find the session through these.
const COPIED_ON_LINUX = ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];

export function terminalEnv(source: Record<string, string | undefined> = process.env, platform = process.platform): Record<string, string> {
  const localeNames = Object.keys(source).filter((name) => name.startsWith("LC_"));
  const linuxNames = platform === "linux" ? COPIED_ON_LINUX : [];
  const env: Record<string, string> = {};
  for (const name of [...COPIED, ...localeNames, ...linuxNames]) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.TERM_PROGRAM = "desk";
  env.TERM_PROGRAM_VERSION = packageJson.version;
  return env;
}
