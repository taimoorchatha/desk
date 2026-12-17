// Keys that move between a chat's branches without the mouse. Each is a
// command and a keybinding, so the owner can rebind it.
import { branchOf } from "../../../branches/view.ts";
import { conversationOrder } from "../../../loop/request.ts";
import type { Command, Keybinding } from "../../slots.tsx";
import { openThreadFrom, type Store } from "../../store.ts";
import { switchersOf, type Switcher } from "./switcher.tsx";

// A branch steps at the first switcher at or after the point it forked from; the
// chat's first thread, at the lowest switcher in its view. Nothing when there is none.
function ownSwitcher(store: Store, thread: string): Switcher | undefined {
  const switchers = [...switchersOf(store, thread).values()];
  const branch = branchOf(store.get().events.get(thread) ?? []);
  if (!branch) return switchers.at(-1);
  // A fork under a reply that used tools parts after the tool result, so a switcher's
  // point isn't always `after` itself.
  const order = conversationOrder(store.viewOf(thread)).map((item) => item.id);
  const positionOf = (point: string | null) => (point === null ? -1 : order.indexOf(point));
  return switchers.find((each) => positionOf(each.point) >= positionOf(branch.after));
}

function step(id: string, title: string, direction: -1 | 1): Command {
  const run = async ({ store, thread }: { store: Store; thread: string }) => {
    const found = ownSwitcher(store, thread);
    const next = found?.groups[found.mine + direction];
    if (next) openThreadFrom({ from: thread, thread: next.threads[0]!.id, beside: false });
  };
  return { id, title, run };
}

const parentCommand: Command = {
  id: "branches.parent",
  title: "Go to the parent branch",
  run: async ({ store, thread }) => {
    const parent = branchOf(store.get().events.get(thread) ?? [])?.from;
    if (parent) openThreadFrom({ from: thread, thread: parent, beside: false });
  },
};

const previous = step("branches.previous", "Previous branch at this fork", -1);
const next = step("branches.next", "Next branch at this fork", 1);

export const branchCommands: Command[] = [previous, next, parentCommand];
// Matched by KeyboardEvent.code. On a Mac they win over the character Option types (∫, ≤, ≥, π),
// which the dispatcher then doesn't let into the message box.
export const branchKeys: Keybinding[] = [
  { keys: "Alt+,", command: previous.id, inInputs: true, winsOnMac: true },
  { keys: "Alt+.", command: next.id, inInputs: true, winsOnMac: true },
  { keys: "Alt+P", command: parentCommand.id, inInputs: true, winsOnMac: true },
];
