// Every cap desk puts on what chats do on their own, in one place: the
// built-in numbers, and the owner's own from the `limits` section of
// permissions.json. The file is the owner's (no tool or command can write
// it), so only the owner raises a limit. Code that enforces a limit only
// reads it here.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config.ts";

export type Limits = {
  // Chats talking to chats: messages waiting in one chat, messages in a
  // chain of chats, and messages one task may send in all.
  peers: { maxWaiting: number; maxHops: number; maxPerOrigin: number };
  // Steps (model calls) in one reply.
  replySteps: number;
  // Forks between a branch and its root.
  branches: { maxDepth: number };
  // Side questions: how many answer at once per chat, and steps in each.
  btw: { maxAtOnce: number; maxSteps: number };
  // Chats under chats (docs/spec/child-chats.md, decision 7): levels under a
  // top-level chat, chats one chat's model started that aren't archived,
  // model-started chats running at once in one family, tokens for each one a
  // model starts, the triage worker's automatic continues per parent per
  // hour, and the most one triage call reads and writes.
  children: { maxDepth: number; maxPerChat: number; maxLive: number; budgetTokens: number; autoContinuesPerHour: number; triageTokens: number };
};

// The values desk ships with. They are the tight ones: a missing or broken
// file can only fall back to these, never to something looser. Frozen at
// every level, so no code that imports them can raise one for everyone else.
export const DEFAULT_LIMITS: Limits = Object.freeze({
  peers: Object.freeze({ maxWaiting: 10, maxHops: 3, maxPerOrigin: 20 }),
  replySteps: 100,
  branches: Object.freeze({ maxDepth: 16 }),
  btw: Object.freeze({ maxAtOnce: 2, maxSteps: 3 }),
  children: Object.freeze({ maxDepth: 3, maxPerChat: 20, maxLive: 4, budgetTokens: 500_000, autoContinuesPerHour: 3, triageTokens: 4000 }),
});

const count = z.number().int().min(1).optional();

// Strict, so a misspelt limit is reported instead of silently doing nothing.
const limitsSection = z.strictObject({
  peers: z.strictObject({ maxWaiting: count, maxHops: count, maxPerOrigin: count }).optional(),
  replySteps: count,
  branches: z.strictObject({ maxDepth: count }).optional(),
  btw: z.strictObject({ maxAtOnce: count, maxSteps: count }).optional(),
  children: z
    .strictObject({ maxDepth: count, maxPerChat: count, maxLive: count, budgetTokens: count, autoContinuesPerHour: count, triageTokens: count })
    .optional(),
});

// The rest of the file belongs to rules.ts, so only `limits` is checked here.
const ownerFile = z.object({ limits: limitsSection.optional() });

// The built-in values with the owner's numbers over them. A new object on
// every call: a reader that changes what it was given changes only its own.
function withOwn(own: z.infer<typeof limitsSection>): Limits {
  const standard = DEFAULT_LIMITS;
  return {
    peers: {
      maxWaiting: own.peers?.maxWaiting ?? standard.peers.maxWaiting,
      maxHops: own.peers?.maxHops ?? standard.peers.maxHops,
      maxPerOrigin: own.peers?.maxPerOrigin ?? standard.peers.maxPerOrigin,
    },
    replySteps: own.replySteps ?? standard.replySteps,
    branches: { maxDepth: own.branches?.maxDepth ?? standard.branches.maxDepth },
    btw: {
      maxAtOnce: own.btw?.maxAtOnce ?? standard.btw.maxAtOnce,
      maxSteps: own.btw?.maxSteps ?? standard.btw.maxSteps,
    },
    children: {
      maxDepth: own.children?.maxDepth ?? standard.children.maxDepth,
      maxPerChat: own.children?.maxPerChat ?? standard.children.maxPerChat,
      maxLive: own.children?.maxLive ?? standard.children.maxLive,
      budgetTokens: own.children?.budgetTokens ?? standard.children.budgetTokens,
      autoContinuesPerHour: own.children?.autoContinuesPerHour ?? standard.children.autoContinuesPerHour,
      triageTokens: own.children?.triageTokens ?? standard.children.triageTokens,
    },
  };
}

// The limits in force. Never throws: a broken file or section gives the
// defaults and says why, so a reply keeps its caps and Settings shows the
// problem. One small file read per call, however long the history is.
export function loadLimits(file = join(config.home, "permissions.json")): { limits: Limits; problem?: string } {
  if (!existsSync(file)) return { limits: withOwn({}) };
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    return { limits: withOwn({}), problem: `${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const parsed = ownerFile.safeParse(json);
  if (!parsed.success) return { limits: withOwn({}), problem: `${file}: ${z.prettifyError(parsed.error)}` };
  return { limits: withOwn(parsed.data.limits ?? {}) };
}
