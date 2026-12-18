// System folders only. A program found by bare name would come from the
// command's PATH, resolved against the workspace, where a planted copy (say
// node_modules/.bin/nice) would run outside the sandbox.
export const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

// Every command runs at lower priority, so agent work yields to desk and the
// owner's apps (docs/spec/pool.md). It sits outside the sandbox's wrapper and
// execs it at once; the command and all it starts inherit the priority.
// Only the OS's own folders, not /usr/local, which a user-level installer can
// write to: nice runs outside the sandbox, so a planted copy there would run
// unsandboxed on every command.
export const NICE = Bun.which("nice", { PATH: "/usr/bin:/bin" }) ?? "/usr/bin/nice";
export const NICE_ARGS = ["-n", "10"];
