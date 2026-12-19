// The panel's keys. Each is a command and a keybinding, so the owner can
// rebind it; the command tells the panel of its chat, which holds the topic.
import { isTextField } from "../../keys.ts";
import type { Command, CommandContext, Keybinding } from "../../slots.tsx";
import { agentChatRefusal } from "./agent-chat.ts";
import { ASK_SELECTION } from "./ask-selection.tsx";
import { askAbout, rememberedPick } from "./selection.ts";
import { showPanel } from "./state.ts";

export const PANEL_ACTION = "desk:tangent-action";
export type PanelAction = "previous" | "next" | "copy" | "continue" | "subtask" | "discard";
export type PanelActionDetail = { thread: string; action: PanelAction };

function actionCommand(action: PanelAction, title: string): Command {
  const run = async ({ thread }: CommandContext) => {
    const detail: PanelActionDetail = { thread, action };
    window.dispatchEvent(new CustomEvent(PANEL_ACTION, { detail }));
  };
  return { id: `tangents.topic.${action}`, title, run };
}

const open: Command = {
  id: "tangents.open",
  title: "Ask on the side",
  run: async ({ store, thread }) => {
    if (!thread) return;
    const refusal = agentChatRefusal(store, thread);
    if (refusal) return refusal;
    showPanel(thread, { focus: true });
  },
};
const focusInput: Command = { id: "tangents.focus", title: "Write a follow-up on the side", run: open.run };
// The words selected in a message, or picked before the palette took the caret.
const askSelection: Command = {
  id: "tangents.selection",
  title: ASK_SELECTION,
  run: async ({ store, thread }) => {
    const refusal = thread ? agentChatRefusal(store, thread) : undefined;
    if (refusal) return refusal;
    const picked = rememberedPick();
    if (!picked) return "Select some words in a message first.";
    askAbout(picked);
  },
};
const previous = actionCommand("previous", "Previous side topic");
const next = actionCommand("next", "Next side topic");
const copy = actionCommand("copy", "Copy the side answer");
const carryOn = actionCommand("continue", "Continue the side question as a branch");
const subtask = actionCommand("subtask", "Run the side question as a subtask");
const discard = actionCommand("discard", "Discard the side topic");

export const panelCommands = [open, askSelection, focusInput, previous, next, copy, carryOn, subtask, discard];

const isInPanel = (target: EventTarget | null) => (target as Element | null)?.closest?.(".tangent-panel") != null;
// Letters belong to the panel only while focus is on it but not in its input, where they type.
const isInPanelOutsideInput = (_: CommandContext, target: EventTarget | null) => isInPanel(target) && !isTextField(target);
// Shift+arrows select text in an input with words in it, and step topics otherwise.
const isSteppable = (_: CommandContext, target: EventTarget | null) => {
  const isEmpty = (target as HTMLTextAreaElement | null)?.value === "";
  return isInPanel(target) && (!isTextField(target) || isEmpty);
};

export const panelKeys: Keybinding[] = [
  { keys: "Alt+/", command: open.id, inInputs: true, winsOnMac: true },
  { keys: "Alt+Shift+/", command: askSelection.id },
  { keys: "Shift+ArrowLeft", command: previous.id, inInputs: true, when: isSteppable },
  { keys: "Shift+ArrowRight", command: next.id, inInputs: true, when: isSteppable },
  { keys: "c", command: copy.id, when: isInPanelOutsideInput },
  { keys: "f", command: focusInput.id, when: isInPanelOutsideInput },
  { keys: "b", command: carryOn.id, when: isInPanelOutsideInput },
  { keys: "s", command: subtask.id, when: isInPanelOutsideInput },
  { keys: "Delete", command: discard.id, when: isInPanelOutsideInput },
];
