// What a chat needs from the owner, in view (issue #140): one state read from
// the log, an open card first, then the model's typed needs_you, cleared by
// the owner's message or need "none"; drawn as the gold mark with its next
// step on the chat's row, its pane tab and a minimized pane's bar.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { StoredEvent } from "../../src/types.ts";
import { buildTree, familyOf, hasOpenAsk } from "../../src/web/packages/children/tree.ts";
import { NeedMark } from "../../src/web/packages/needs-you/mark.tsx";
import { needOf } from "../../src/web/packages/needs-you/need.ts";
import { MinimizedBar } from "../../src/web/packages/panes/minimized.tsx";
import { rowSummary } from "../../src/web/packages/panes/row.tsx";
import { TabLabel } from "../../src/web/packages/panes/tabs.tsx";
import { createStore, StoreContext, type Store } from "../../src/web/store.ts";
import { answered, asked, childOf, created, event } from "./children-kit.tsx";

const needs = (thread: string, need: string, next?: string) => event(thread, "needs.you", next === undefined ? { need } : { need, next });
const owner = (thread: string, text: string) => event(thread, "msg.user", { text, clientId: text });
const fromParent = (thread: string) => event(thread, "msg.user", { text: "task", clientId: "c", from: { parent: { thread: "p", call: "c1" } } });
const askOf = (thread: string, askId: string, tool: string) => event(thread, "perm.asked", { askId, tool });

function storeWith(events: StoredEvent[]): Store {
  const store = createStore();
  for (const each of events) store.apply({ type: "event", event: each });
  store.apply({ type: "synced", cursor: store.get().cursor });
  return store;
}
const draw = (store: Store, node: React.ReactNode) => renderToStaticMarkup(<StoreContext.Provider value={store}>{node}</StoreContext.Provider>);

test("a typed need shows until the owner writes, a message desk wrote doesn't clear it, and none takes it back", () => {
  const open = needs("a", "answer", "reply yes to both");
  expect(needOf([created("a", "A"), open])).toEqual({ kind: "answer", next: "reply yes to both", event: open.id });
  expect(needOf([created("a", "A"), open, fromParent("a")])).toMatchObject({ next: "reply yes to both" });
  expect(needOf([created("a", "A"), open, owner("a", "yes")])).toBeNull();
  expect(needOf([created("a", "A"), open, needs("a", "none")])).toBeNull();
  // An owner's message from before the call clears nothing.
  expect(needOf([created("a", "A"), owner("a", "go"), open])).toMatchObject({ kind: "answer" });
});

test("an answer the owner queued while the call's reply ran clears the need once the chat works again", () => {
  const started = (thread: string, id: string) => event(thread, "execution.started", { executionId: id });
  const ended = (thread: string, id: string) => event(thread, "execution.ended", { executionId: id, outcome: "completed" });
  const open = needs("a", "answer", "reply yes to both");
  const asWritten = [created("a", "A"), owner("a", "plan the move"), started("a", "x1"), owner("a", "yes to both"), open, ended("a", "x1")];
  // Until the next execution starts, the model hasn't seen the answer.
  expect(needOf(asWritten)).toMatchObject({ next: "reply yes to both" });
  const assistant = event("a", "msg.assistant", { executionId: "x2", content: [{ type: "text", text: "Great, doing both now." }] });
  expect(needOf([...asWritten, started("a", "x2"), assistant, ended("a", "x2")])).toBeNull();
});

test("an open card wins over a typed need, and the typed need is back once the card is answered", () => {
  const open = needs("a", "review", "look over the diff");
  const card = askOf("a", "k1", "run_command");
  expect(needOf([created("a", "A"), open, card])).toEqual({ kind: "approval", next: "Allow run_command?", event: card.id });
  expect(needOf([created("a", "A"), card, open])).toMatchObject({ kind: "approval" });
  expect(needOf([created("a", "A"), open, card, answered("a", "k1")])).toMatchObject({ kind: "review", next: "look over the diff" });
  expect(needOf([created("a", "A"), asked("a", "k2"), answered("a", "k2")])).toBeNull();
});

test("every needs-you reader sees a typed need: the row's snippet, the ask check and a folded family", () => {
  const parent = created("p", "Parent");
  const events = [created("c", "Child", childOf("p")), needs("c", "sign-in", "sign in to the dashboard")];
  expect(rowSummary(events).ask).toBe("sign in to the dashboard");
  expect(hasOpenAsk(events)).toBe(true);
  const store = storeWith([parent, ...events]);
  const tree = buildTree([...store.get().threads.values()]);
  expect(familyOf(tree, "p", store.get().events).needsYou).toBe(true);
});

test("the gold mark draws the next step as text on the chat's row, and goes when the owner replies", () => {
  const store = storeWith([created("a", "A"), needs("a", "answer", "<b>reply</b> yes")]);
  const html = draw(store, <NeedMark thread="a" />);
  expect(html).toContain('class="needs-you" title="Needs you: &lt;b&gt;reply&lt;/b&gt; yes"');
  expect(html).toContain('<span class="needs-you-next">Needs you: &lt;b&gt;reply&lt;/b&gt; yes</span>');
  store.apply({ type: "event", event: owner("a", "yes") });
  expect(draw(store, <NeedMark thread="a" />)).toBe("");
});

test("the pane tab and the minimized bar carry the mark, and the bar says the step to a screen reader", () => {
  const store = storeWith([created("a", "Plan"), needs("a", "approval", "approve the read-only access")]);
  const tab = draw(store, <TabLabel store={store} thread="a" selected={false} onSelect={() => {}} onClose={() => {}} />);
  expect(tab).toContain("Needs you: approve the read-only access");
  const leaf = { type: "leaf" as const, id: "l1", tabs: [{ kind: "chat" as const, thread: "a" }], active: 0, minimized: true };
  const bar = draw(store, <MinimizedBar store={store} leaf={leaf} direction="horizontal" onRestore={() => {}} />);
  expect(bar).toContain('aria-label="Restore Plan, needs you: approve the read-only access"');
  expect(bar).toContain("Needs you: approve the read-only access");
  // The gold mark says it; the bar's own "!" would say it twice.
  expect(bar).not.toContain("pane-bar-glyph");
});
