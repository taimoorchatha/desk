// Six heavy chats need about 5.7 cores. GitHub's runner has 2, so there the
// budget would miss with no slowdown in the code. In CI only, the count
// follows the cores (never under 4, never over 6); every budget stays the same.
// Chats are picked in rotation (stream, cmd, walk, spawns), so four is the
// fewest that runs every kind. The CI run therefore exercises every isolation
// fix on a small machine, and only the owner's Mac, with exactly six, proves
// the six-chat budget.
export const MAC_HEAVY_CHATS = 6;
const CI_MIN_HEAVY_CHATS = 4;

export function heavyChatCount(env: Record<string, string | undefined>, cores: number) {
  const inCI = env.CI !== undefined && env.CI !== "";
  if (!inCI) return MAC_HEAVY_CHATS;
  return Math.max(CI_MIN_HEAVY_CHATS, Math.min(MAC_HEAVY_CHATS, cores));
}
