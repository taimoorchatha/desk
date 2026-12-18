// The environment for every program desk starts outside the sandbox (lsof,
// osascript, launchctl, systemctl, ps, the sign-in window). desk's own
// environment can hold the model key and DESK_* settings that bun loaded from
// ~/.env, and those programs, or anything planted in their way, have no use for it.
// PATH is fixed to system folders; the rest is copied only when named.
const SYSTEM_FOLDERS = "/usr/bin:/bin:/usr/sbin:/sbin";
const BASE_NAMES = ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG"];

export function smallEnv(extraNames: string[] = [], source: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = { PATH: SYSTEM_FOLDERS };
  for (const name of [...BASE_NAMES, ...extraNames]) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}
