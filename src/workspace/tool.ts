// change_workspace: the model proposes moving its chat to another folder,
// and the owner answers on a card, every time. A move makes the whole folder
// writable by the chat's commands, so no rule and no "Always" can stand in
// for that click, and the card shows the real folder rather than what the
// model typed. See docs/spec/workspace-change.md, "The model's change".
import { resolve } from "node:path";
import { z } from "zod";
import { expandHome } from "../tools/paths.ts";
import type { ToolDef } from "../types.ts";
import { checkFolder } from "./folder.ts";

const moveInput = z.object({ path: z.string().min(1).max(4096), reason: z.string().min(1).max(500) });
type MoveInput = z.infer<typeof moveInput>;

// The characters checkFolder refuses in a path, and the two line separators.
// The model writes the reason the owner reads on the card: kept to one line,
// it can't pose as a second "to" line under the folders.
const UNSEEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;

const CARD_REASON =
  "The model wants this chat to work in another folder. Commands will be able to write anywhere in it, " +
  "everything this chat has read comes along, and 'Always' answers given here stop applying.";

// A folder problem is a clause, though one of checkFolder's ends its sentence itself.
function sentence(problem: string): string {
  return problem.endsWith(".") ? problem : `${problem}.`;
}

export const changeWorkspaceTool: ToolDef<MoveInput> = {
  name: "change_workspace",
  description:
    "Move this chat to another folder, so that from your next step on, files and commands are there. Use it only " +
    "when the owner asks to work in another folder or project. The owner approves every move. A relative path is " +
    "taken from the current folder.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "The folder to work in: absolute, under ~/, or relative to the current folder" },
      reason: { type: "string", description: "One line for the owner: why this chat should move there" },
    },
    required: ["path", "reason"],
  },
  parse(input) {
    const result = moveInput.safeParse(input);
    if (!result.success) throw new Error(z.prettifyError(result.error));
    return result.data;
  },
  kind: "other",
  parallel: false,
  // It changes no file, so a step holding only the move snapshots nothing.
  checkpoint: false,
  title: (input) => `move to ${input.path}`,
  async run(input, ctx) {
    const current = ctx.workspace;
    const refused = (problem: string) => ({ output: `${sentence(problem)} This chat still works in ${current}.`, isError: true });
    if (!ctx.ask || !ctx.moveWorkspace) return refused("This chat can't be moved from here.");

    const checked = checkFolder(input.path, current, { forModel: true });
    if ("problem" in checked) return refused(checked.problem);
    const target = checked.folder;
    if (target === current) return { output: `This chat already works in ${target}.` };

    // The owner reads the folder the move would really use.
    const lines = [`from ${current}`, `to ${target}`];
    const typed = resolve(current, expandHome(input.path));
    if (typed !== target) lines.push(`(${input.path} is a link to ${target})`);
    lines.push("", `The model's reason: ${input.reason.replace(UNSEEN, " ")}`);
    const others = ctx.threads?.listChats(true) ?? [];
    const isInUse = others.some((chat) => chat.workspace === target);
    const reason = isInUse ? CARD_REASON : `${CARD_REASON} No chat works in that folder now.`;

    const allowed = await ctx.ask({ tool: "change_workspace", reason, summary: lines.join("\n"), once: true });
    // ask says only yes or no, and a drain's cancel reaches here before the
    // drain's own result, so the text can't claim the owner said no.
    if (!allowed) return refused("The move wasn't allowed (denied, stopped, or desk restarted while asking).");

    // "This step", since one of these refusals is that the chat moved meanwhile.
    const problem = ctx.moveWorkspace(target, ctx.call);
    if (problem) return { output: `${sentence(problem)} The move wasn't made, and this step still works in ${current}.`, isError: true };
    return {
      output:
        `This chat now works in ${target} (it was ${current}). From your next step on, files and commands are there. ` +
        "Paths and file contents from earlier refer to the old folder; re-read files before editing them.",
    };
  },
};
