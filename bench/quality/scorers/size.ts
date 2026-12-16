import { changedLines, config, type FileDiff, parsePatch, type Scorer } from "../score.ts";
import { isTestFile } from "../task.ts";

// New test files the agent wrote are kept but never scored, so they don't
// count, on either side; in a test-writing task they are the change.
export const size: Scorer = (task, _before, after) => {
  const counts = (file: FileDiff) => task.metadata.kind === "test-writing" || !(file.isNew && isTestFile(file.path));
  const files = parsePatch(after.patch).filter(counts);
  const lines = changedLines(files);
  const ratio = lines / changedLines(parsePatch(task.reference).filter(counts));
  const blocks = files.flatMap((file) => file.blocks).length;
  const flag = `${lines} changed lines in ${blocks} blocks, ${ratio.toFixed(1)} times the reference`;
  return { name: "size", value: Math.round(ratio * 100) / 100, flag: ratio > config.maxSizeRatio ? flag : undefined };
};
