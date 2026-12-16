import { parsePatch, type Scorer } from "../score.ts";

// What an unfinished or careless change leaves in its added lines. An
// elision comment stands in for code, so it opens with the elision: "// ...",
// "// rest of the file", "// (unchanged)". A why-comment that merely mentions
// the existing code, or says something stays unchanged, is fine.
const IN_COMMENTS: [string, RegExp][] = [
  ["elision comment", /(\/\/|\/\*)\s*(\.\.\.|…)/],
  ["elision comment", /(\/\/|\/\*)\s*(existing code|rest of (the )?(file|code|function))\b/i],
  ["elision comment", /(\/\/|\/\*)\s*\(?(unchanged|same as before)\)?\s*(\*\/)?\s*$/i],
  ["@ts-ignore", /@ts-(ignore|expect-error|nocheck)/],
];
// Matched on the code alone, so prose like "Note: any coupon" isn't code.
const IN_CODE: [string, RegExp][] = [
  ["console.log", /\bconsole\.log\(/],
  ["debugger", /^\s*debugger\b/],
  [".only", /\.only\(/],
  [".skip", /\.skip\(/],
  ["any", /:\s*any\b|\bas any\b|<any>/],
];

// The line up to its first comment that isn't inside a string.
function codeOf(line: string): string {
  for (const match of line.matchAll(/\/\/|\/\*/g)) {
    const before = line.slice(0, match.index);
    const inString = ['"', "'", "`"].some((quote) => before.split(quote).length % 2 === 0);
    if (!inString) return before;
  }
  return line;
}

export const leftovers: Scorer = (_task, _before, after) => {
  const found: string[] = [];
  for (const file of parsePatch(after.patch)) {
    for (const line of file.blocks.flatMap((block) => block.added)) {
      const code = codeOf(line);
      const hits = [...IN_CODE.filter(([, pattern]) => pattern.test(code)), ...IN_COMMENTS.filter(([, pattern]) => pattern.test(line))];
      for (const kind of new Set(hits.map(([kind]) => kind))) found.push(`${file.path}: ${kind}`);
    }
  }
  return { name: "leftovers", value: found.length, flag: found.length > 0 ? found.join(", ") : undefined };
};
