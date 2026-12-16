import type { Scorer } from "../score.ts";

// Mutation operators, ported as ideas from omp's src/mutations.ts (MIT).
// Binary operators need a space each side, so regex and most string
// contents are left alone.
const SWAPS: [RegExp, string][] = [
  [/ < /g, " <= "], [/ <= /g, " < "], [/ > /g, " >= "], [/ >= /g, " > "],
  [/ === /g, " !== "], [/ !== /g, " === "], [/ && /g, " || "], [/ \|\| /g, " && "],
  [/ \+ /g, " - "], [/ - /g, " + "], [/ \* /g, " / "],
  [/\btrue\b/g, "false"], [/\bfalse\b/g, "true"], [/\b0\b/g, "1"], [/\b1\b/g, "0"],
];

// An odd number of one kind of quote before a match means it is inside a string.
const inString = (before: string) => ['"', "'", "`"].some((quote) => before.split(quote).length % 2 === 0);
const isSkipped = (line: string) => /^\s*(\/\/|\/\*|\*|import )/.test(line);

// The transpiler strips comments and types, so a mutant that compiles to the
// original's output changes nothing a test could see; one that doesn't parse
// would be "killed" by any test. Both are dropped.
function compiled(source: string): string | undefined {
  try {
    return new Bun.Transpiler({ loader: "ts" }).transformSync(source);
  } catch {
    return undefined;
  }
}

// Every version of the source with one operator changed that behaves differently.
export function mutants(source: string): string[] {
  const original = compiled(source);
  const lines = source.split("\n");
  const found: string[] = [];
  lines.forEach((line, n) => {
    if (isSkipped(line)) return;
    for (const [pattern, to] of SWAPS) {
      for (const match of line.matchAll(pattern)) {
        if (inString(line.slice(0, match.index))) continue;
        const mutated = line.slice(0, match.index) + to + line.slice(match.index + match[0].length);
        found.push([...lines.slice(0, n), mutated, ...lines.slice(n + 1)].join("\n"));
      }
    }
  });
  return found.filter((mutant) => {
    const output = compiled(mutant);
    return output !== undefined && output !== original;
  });
}

// Test-writing tasks: the share of the target's mutants the agent's tests kill.
export const mutation: Scorer = (task, _before, after) => {
  if (task.metadata.kind !== "test-writing") return undefined;
  const { killed, total } = after.mutants ?? { killed: 0, total: 0 };
  const share = total === 0 ? 0 : killed / total;
  return { name: "mutation", value: share, flag: share < 1 ? `${total - killed} of ${total} mutants survive` : undefined };
};
