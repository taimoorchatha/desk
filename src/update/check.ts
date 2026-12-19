// The running desk's look for a newer release, at most once a day and only
// while the owner's `updates.check` switch is on (docs/spec/update.md). It
// reads a version number and downloads nothing.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const DAY_MS = 24 * 60 * 60 * 1000;

export type UpdateCheckDeps = {
  file: () => string; // $DESK_HOME/update-check.json: when desk last asked, and the answer
  current: string; // this desk's version
  enabled: () => boolean;
  newest: () => Promise<string>; // throws when GitHub can't be asked
  now: () => number;
};

type Last = { checkedAt: number; latest: string | null };

function readLast(file: string): Last | null {
  if (!existsSync(file)) return null;
  try {
    const last = JSON.parse(readFileSync(file, "utf8"));
    const isValid = typeof last?.checkedAt === "number" && (typeof last.latest === "string" || last.latest === null);
    return isValid ? last : null;
  } catch {
    return null;
  }
}

// Returns the newer version when one is known, else null.
export function createUpdateCheck(deps: UpdateCheckDeps): () => Promise<string | null> {
  // Pages that ask at the same moment share one question to GitHub.
  let asking: Promise<void> | null = null;

  // A failed attempt counts as the day's, so an unreachable GitHub isn't asked
  // on every page load; the newer version found before is kept.
  async function ask(last: Last | null): Promise<void> {
    const latest = await deps.newest().catch(() => last?.latest ?? null);
    writeFileSync(deps.file(), JSON.stringify({ checkedAt: deps.now(), latest }), { mode: 0o600 });
  }

  return async function available() {
    if (!deps.enabled()) return null;
    const last = readLast(deps.file());
    const age = last === null ? Infinity : deps.now() - last.checkedAt;
    // A clock set back would otherwise put the next look off until it caught up.
    const isDue = age >= DAY_MS || age < 0;
    if (isDue) {
      asking ??= ask(last).finally(() => (asking = null));
      await asking;
    }
    const latest = readLast(deps.file())?.latest ?? null;
    const isNewer = latest !== null && Bun.semver.order(latest, deps.current) > 0;
    return isNewer ? latest : null;
  };
}
