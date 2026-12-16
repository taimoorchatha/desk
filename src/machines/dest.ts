// Where desk reaches a machine: `[user@]host`, from a small set of characters.
// It can't start with `-`, so ssh never reads it as an option, and it carries
// no `%`, space, quote or `:`, so it stays safe inside a ProxyCommand from the
// owner's own config, which ssh runs through a shell with the host put in.
const USER = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,31}$/;
const HOST = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
const NAME_LENGTH = 24;

export type Dest = { text: string; host: string; user?: string };

export function parseDest(text: string): Dest {
  const at = text.indexOf("@");
  const user = at === -1 ? undefined : text.slice(0, at);
  const host = at === -1 ? text : text.slice(at + 1);
  const isUserOk = user === undefined || USER.test(user);
  if (!isUserOk || !HOST.test(host)) {
    // The text isn't echoed: it may hold control characters meant for a terminal.
    throw new Error(
      "a machine is [user@]host, with letters, digits, dots, dashes and underscores only. " +
        "A port or an IPv6 address belongs in a Host block in ~/.ssh/config; then use that block's name here.",
    );
  }
  return user === undefined ? { text, host } : { text, host, user };
}

// A short name for the machine, unique among `taken`: box, box-2, box-3.
export function machineName(host: string, taken: string[]): string {
  const base = host.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, NAME_LENGTH) || "machine";
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const name = base.slice(0, NAME_LENGTH - suffix.length) + suffix;
    if (!taken.includes(name)) return name;
  }
}
