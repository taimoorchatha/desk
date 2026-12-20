// Redact message…, Redact command… and Redact output… in desk's right-click
// menu. Each opens the same reason and confirm card as the Redact button
// under the message or step, never a copy of it, so the menu keeps the
// confirm step and shows the route's refusals (a 409) exactly as the card does.
import type { EventData, StoredEvent } from "../../../types.ts";
import type { MenuContext, MenuItem } from "../context/item.ts";

// The cards drawn on the page. tab: the thread of the tab that draws one,
// since an event a branch inherits shows in every branch's tab at once.
type Card = { event: string; tab: string; open: () => void };
const cards = new Set<Card>();

// redact.tsx's card adds itself while it can redact; the returned function removes it.
export function addCard(card: Card): () => void {
  cards.add(card);
  return () => void cards.delete(card);
}

function cardFor(event: string, tab: string): Card | undefined {
  for (const card of cards) if (card.event === event && card.tab === tab) return card;
  return undefined;
}

// Opens the card for this event in this tab, exactly as a click on its
// button would; false when no such card is drawn.
function requestRedact(event: string, tab: string): boolean {
  const card = cardFor(event, tab);
  if (!card) return false;
  card.open();
  return true;
}

function targetEvent(ctx: MenuContext): string {
  const { target } = ctx.picked;
  return target.kind === "message" || target.kind === "tool" ? target.event : "";
}

// The step in the tab's view, which holds the steps a branch inherits:
// undefined when it isn't there, and no end while it runs.
type Step = { end: StoredEvent | undefined };

function stepOf(ctx: MenuContext): Step | undefined {
  const view = ctx.store.viewOf(ctx.thread);
  const started = view.find((event) => event.id === targetEvent(ctx));
  if (!started) return undefined;
  const { callId } = started.data as EventData["tool.started"];
  const end = view.find((event) => event.type === "tool.ended" && (event.data as EventData["tool.ended"]).callId === callId);
  return { end };
}

function isRedacted(ctx: MenuContext, event: string): boolean {
  const isRedactionOf = (each: StoredEvent) => each.type === "event.redacted" && (each.data as EventData["event.redacted"]).target === event;
  return ctx.store.viewOf(ctx.thread).some(isRedactionOf);
}

// A step's buttons are drawn only once it has ended and its line is open.
function whyNotNow(ctx: MenuContext, step: Step | undefined, event: string): string | null {
  if (!step?.end) return "The step hasn't finished.";
  if (!cardFor(event, ctx.thread)) return "Open the steps to redact it.";
  return null;
}

// The card may have gone between the right-click and the choice, as when a reply re-renders.
function open(ctx: MenuContext, event: string): string | void {
  if (!requestRedact(event, ctx.thread)) return "That can't be redacted from here now.";
}

export const redactMenu: MenuItem[] = [
  {
    on: "message",
    id: "redact.message",
    title: "Redact message…",
    group: "danger",
    // A message's card is drawn whenever it can be redacted, so no card means it never applies.
    hidden: (ctx) => !cardFor(targetEvent(ctx), ctx.thread),
    run: (ctx) => open(ctx, targetEvent(ctx)),
  },
  {
    on: "tool",
    id: "redact.command",
    title: "Redact command…",
    group: "danger",
    hidden: (ctx) => !stepOf(ctx) || isRedacted(ctx, targetEvent(ctx)),
    disabled: (ctx) => whyNotNow(ctx, stepOf(ctx), targetEvent(ctx)),
    run: (ctx) => open(ctx, targetEvent(ctx)),
  },
  {
    on: "tool",
    id: "redact.output",
    title: "Redact output…",
    group: "danger",
    hidden: (ctx) => {
      const step = stepOf(ctx);
      if (!step) return true;
      return step.end !== undefined && isRedacted(ctx, step.end.id);
    },
    disabled: (ctx) => {
      const step = stepOf(ctx);
      return whyNotNow(ctx, step, step?.end?.id ?? "");
    },
    run: (ctx) => open(ctx, stepOf(ctx)?.end?.id ?? ""),
  },
];
