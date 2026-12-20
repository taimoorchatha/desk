// The tool timeline's items for the context menu: copy what a step ran and what
// it printed. Each writes inside the click, with no await before the clipboard,
// or Safari refuses it.
import type { EventData, StoredEvent } from "../../types.ts";
import type { MenuContext, MenuItem } from "./context/item.ts";

// Off https and off localhost the browser has no clipboard API at all.
const noClipboard = () => (navigator.clipboard ? null : "The browser allows copying only on https or localhost.");

// The text a step's Copy button copies: an older command event kept its
// stdout and stderr apart.
export function outputText(ended: EventData["tool.ended"]): string {
  const display = ended.display;
  if (display?.type !== "command") return ended.output;
  const isOlderEvent = display.stdout !== undefined || display.stderr !== undefined;
  if (!isOlderEvent) return ended.output;
  return [display.stdout, display.stderr].filter((part) => part).join("\n");
}

function startedOf(ctx: MenuContext): EventData["tool.started"] | undefined {
  if (ctx.picked.target.kind !== "tool") return undefined;
  const { thread, event } = ctx.picked.target;
  return ctx.store.viewOf(thread).find((each) => each.id === event)?.data as EventData["tool.started"] | undefined;
}

function endedOf(ctx: MenuContext): EventData["tool.ended"] | undefined {
  const started = startedOf(ctx);
  if (!started || ctx.picked.target.kind !== "tool") return undefined;
  const isItsEnd = (event: StoredEvent) => event.type === "tool.ended" && (event.data as EventData["tool.ended"]).callId === started.callId;
  return ctx.store.viewOf(ctx.picked.target.thread).find(isItsEnd)?.data as EventData["tool.ended"] | undefined;
}

// A shell step's command line, or null for any other tool.
function commandOf(ctx: MenuContext): string | null {
  const started = startedOf(ctx);
  const input = started?.input as { command?: unknown } | undefined;
  const isShell = started?.name === "run_command" && typeof input?.command === "string";
  return isShell ? (input!.command as string) : null;
}

function commandOrInput(ctx: MenuContext): string {
  return commandOf(ctx) ?? JSON.stringify(startedOf(ctx)?.input ?? null, null, 2);
}

// A step that isn't in the tab's view has nothing to copy, so neither item applies.
const isMissing = (ctx: MenuContext) => startedOf(ctx) === undefined;

export const toolsMenuItems: MenuItem[] = [
  {
    on: "tool",
    id: "tool-timeline.copy-input",
    title: (ctx) => (commandOf(ctx) === null ? "Copy input" : "Copy command"),
    group: "copy",
    hidden: isMissing,
    disabled: noClipboard,
    run: (ctx) => navigator.clipboard.writeText(commandOrInput(ctx)),
  },
  {
    on: "tool",
    id: "tool-timeline.copy-output",
    title: "Copy output",
    group: "copy",
    hidden: isMissing,
    disabled: (ctx) => (endedOf(ctx) ? noClipboard() : "The step hasn't finished."),
    run: (ctx) => navigator.clipboard.writeText(outputText(endedOf(ctx)!)),
  },
];
