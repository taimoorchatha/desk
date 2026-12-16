import { config, parsePatch, type Scorer } from "../score.ts";

// Indent levels, at two spaces or one tab each.
const depth = (line: string) => /^[ \t]*/.exec(line)![0].replace(/\t/g, "  ").length / 2;
const conditions = (line: string) => (line.match(/&&|\|\|/g)?.length ?? 0) + 1;
// A final newline ends the last line; it doesn't start another.
const lineCount = (text: string | undefined) => (text === undefined ? 0 : text.replace(/\n$/, "").split("\n").length);

// The owner's code rules (CLAUDE.md) that a diff can show: file length,
// nesting and conditions too big to hold in mind. A file already too long
// before the change isn't the run's doing.
export const houseRules: Scorer = (task, _before, after) => {
  const broken = new Set<string>();
  for (const file of parsePatch(after.patch)) {
    const isNewlyLong = lineCount(after.files[file.path]) > config.maxFileLines && lineCount(task.input[file.path]) <= config.maxFileLines;
    if (isNewlyLong) broken.add(`${file.path}: over ${config.maxFileLines} lines`);
    for (const line of file.blocks.flatMap((block) => block.added)) {
      if (depth(line) > config.maxNesting) broken.add(`${file.path}: nested deeper than ${config.maxNesting}`);
      if (conditions(line) > config.maxConditions) broken.add(`${file.path}: over ${config.maxConditions} conditions in a line`);
    }
  }
  return { name: "house-rules", value: broken.size, flag: broken.size > 0 ? [...broken].join(", ") : undefined };
};
