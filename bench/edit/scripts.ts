// The fake model's moves for a task, so the bench measures desk's mechanics
// offline. After the task's own `before` calls, it reads each file that still
// differs from the expected text, then edits it with the smallest exact
// edit, then says it is done. A mistake spoils the first edit only; the turn
// after a refusal follows its hint mechanically: read again, copy exactly.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeTurn } from "../../src/llm/fake.ts";
import type { LlmRequest } from "../../src/types.ts";
import { stepsThisTurn } from "../isolation/desk.ts";
import { sharedEnds } from "./verify.ts";

// files and expected map workspace-relative paths to their text before and
// after the change. before: the fake model's calls ahead of its edits.
// setup: anything else the workspace needs, such as a toolchain.
export type Task = { id: string; prompt: string; files: Record<string, string>; expected: Record<string, string>; before?: FakeTurn[]; setup?: (workspace: string) => void };

export type Mistake = "none" | "line-numbers" | "unread" | "ambiguous";
const MAX_MOVES = 12;

// The tool names of the model's latest call, and how many edits it has tried this turn.
function history(req: LlmRequest) {
  const assistant = req.messages.filter((message) => message.role === "assistant");
  const names = (message: (typeof assistant)[number] | undefined) =>
    Array.isArray(message?.content) ? message.content.flatMap((block) => (block.type === "tool_use" ? [block.name] : [])) : [];
  const turn = assistant.slice(assistant.length - stepsThisTurn(req));
  return { last: names(assistant.at(-1)), edits: turn.flatMap(names).filter((name) => name === "edit_file").length };
}

// The changed lines with one line of context each side, widened until old_text
// matches once. "ambiguous" takes no context; "line-numbers" pastes read_file's numbers in.
export function exactEdit(path: string, current: string, expected: string, mistake: Mistake = "none") {
  const before = current.split("\n");
  const after = expected.split("\n");
  const { head, tail } = sharedEnds(before, after);
  for (let context = mistake === "ambiguous" ? 0 : 1; ; context++) {
    const from = Math.max(0, head - context);
    const keep = Math.max(0, tail - context);
    const oldLines = before.slice(from, before.length - keep);
    const new_text = after.slice(from, after.length - keep).join("\n");
    const isUnique = current.split(oldLines.join("\n")).length === 2;
    const isWhole = from === 0 && keep === 0;
    if (mistake === "line-numbers") return { path, old_text: oldLines.map((line, i) => `${from + i + 1}\t${line}`).join("\n"), new_text };
    if (isUnique || isWhole || mistake === "ambiguous") return { path, old_text: oldLines.join("\n"), new_text };
  }
}

export function taskScript(task: Task, workspace: string, mistake: Mistake = "none") {
  return (req: LlmRequest): FakeTurn => {
    const step = stepsThisTurn(req);
    const before = task.before ?? [];
    if (step < before.length) return before[step]!;
    if (step >= before.length + MAX_MOVES) return { text: "Giving up." };
    const current = (path: string) => readFileSync(join(workspace, path), "utf8");
    const changed = Object.keys(task.expected).filter((path) => current(path) !== task.expected[path]);
    if (changed.length === 0) return { text: "Done." };

    const { last, edits } = history(req);
    const justRead = last.length > 0 && last.every((name) => name === "read_file");
    const skipsRead = mistake === "unread" && edits === 0;
    if (!justRead && !skipsRead) return { text: "", toolCalls: changed.map((path) => ({ name: "read_file", input: { path } })) };
    const style = edits === 0 ? mistake : "none";
    const calls = changed.map((path) => ({ name: "edit_file", input: exactEdit(path, current(path), task.expected[path]!, style) }));
    return { text: "", toolCalls: calls };
  };
}
