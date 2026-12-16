import { type Block, parsePatch, type Scorer } from "../score.ts";

// The block without whitespace, except inside string literals, where a space
// is output. Quotes close at the line's end, except a template literal's.
function squash(lines: string[]): string {
  let out = "";
  let quote = "";
  for (const line of lines) {
    if (quote !== "`") quote = "";
    for (let i = 0; i < line.length; i++) {
      const char = line[i]!;
      if (quote && char === "\\") {
        out += char + (line[i + 1] ?? "");
        i++;
        continue;
      }
      const isSpaceOutside = !quote && /\s/.test(char);
      if (!isSpaceOutside) out += char;
      if (quote && char === quote) quote = "";
      else if (!quote && /["'`]/.test(char)) quote = char;
    }
    if (quote === "`") out += "\n";
  }
  return out;
}

const sorted = (lines: string[]) => lines.map((line) => line.trim()).sort().join("\n");
const isCommentOrBlank = (line: string) => /^\s*(\/\/|\/\*|\*|$)/.test(line);

// Why a block changes no behaviour, or undefined when it may. Adding a
// comment isn't churn (a why-comment can belong to the change); rewording
// or deleting one is.
function churnKind(block: Block): string | undefined {
  if (squash(block.removed) === squash(block.added)) return "whitespace";
  if (block.removed.length > 1 && sorted(block.removed) === sorted(block.added)) return "reorder";
  const touchesOld = block.removed.length > 0;
  if (touchesOld && [...block.removed, ...block.added].every(isCommentOrBlank)) return "comment";
  return undefined;
}

export const churn: Scorer = (_task, _before, after) => {
  const found: string[] = [];
  for (const file of parsePatch(after.patch)) {
    for (const block of file.blocks) {
      const kind = churnKind(block);
      if (kind) found.push(`${file.path}: ${kind}-only`);
    }
  }
  return { name: "churn", value: found.length, flag: found.length > 0 ? found.join(", ") : undefined };
};
