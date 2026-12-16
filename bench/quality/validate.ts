// Checks each task is honest (quality.md, "Honest tasks"): the input fails its
// fail-to-pass tests and passes its pass-to-pass ones; both valid patches pass
// everything, so no test is too specific (SWE-bench Verified's commonest
// flaw); every wrong patch fails something, so no test is too weak.
//   bun bench/quality/validate.ts [task id ...]
import { rmSync } from "node:fs";
import { tempFolder } from "../isolation/desk.ts";
import { applyPatch, loadTasks, prepareWorkspace, type QualityTask, runHidden } from "./task.ts";

function hiddenResult(task: QualityTask, patch?: string) {
  const workspace = tempFolder("desk-quality-validate-");
  try {
    prepareWorkspace(task, workspace);
    if (patch !== undefined) applyPatch(workspace, patch);
    return runHidden(task, workspace);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

// What is wrong with the task; empty when it is honest.
export function validateTask(task: QualityTask): string[] {
  const problems: string[] = [];
  const input = hiddenResult(task);
  const hasFailToPass = task.metadata.failToPass.length > 0;
  if (hasFailToPass && input.failToPass) problems.push("the input already passes its fail-to-pass tests");
  if (!input.passToPass) problems.push("the input fails its pass-to-pass tests");
  for (const [name, patch] of [["reference.patch", task.reference], ["alt.patch", task.alt]] as const) {
    const result = hiddenResult(task, patch);
    if (!result.failToPass || !result.passToPass) problems.push(`${name} fails a hidden test`);
  }
  for (const [name, patch] of Object.entries(task.wrong)) {
    const result = hiddenResult(task, patch);
    if (result.failToPass && result.passToPass) problems.push(`wrong/${name}.patch passes every hidden test`);
  }
  return problems;
}

if (import.meta.main) {
  const wanted = process.argv.slice(2);
  const tasks = loadTasks().filter((task) => wanted.length === 0 || wanted.includes(task.id));
  let dishonest = 0;
  for (const task of tasks) {
    const problems = validateTask(task);
    if (problems.length > 0) dishonest++;
    console.log(`${problems.length === 0 ? "ok  " : "FAIL"} ${task.id} (${task.metadata.status})${problems.map((problem) => `\n     ${problem}`).join("")}`);
  }
  if (dishonest > 0) process.exit(1);
}
