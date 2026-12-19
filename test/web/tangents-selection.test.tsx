// Words selected in one message: what a /btw about them quotes, and how the
// palette's command and key reach it.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { matchesKeys } from "../../src/web/keys.ts";
import { panelCommands, panelKeys } from "../../src/web/packages/tangents/keys.ts";
import { noteSelection, pick } from "../../src/web/packages/tangents/selection.ts";
import { closePanel, panelOf } from "../../src/web/packages/tangents/state.ts";
import { createStore } from "../../src/web/store.ts";

const box = { top: 10, bottom: 30, right: 200 } as DOMRect;

// One message whose words are a single text node, with its hidden mark.
function message(text: string, where = { event: "a1", tab: "t1", inMessages: true }) {
  const node: any = { nodeType: 3, data: text };
  const root: any = { childNodes: [node], contains: (other: unknown) => other === node || other === root };
  const mark = { dataset: { btwEvent: where.event, btwTab: where.tab } };
  const element: any = { querySelector: (selector: string) => (selector.includes("data-btw-event") ? mark : root) };
  node.parentElement = { closest: (selector: string) => (where.inMessages && selector === ".messages .with-actions" ? element : null) };
  return { node, root };
}

// A selection from `start` in one node to `end` in another.
function selection(from: { node: any; at: number }, to: { node: any; at: number }, shown: string): any {
  const range = {
    startContainer: from.node,
    startOffset: from.at,
    endContainer: to.node,
    endOffset: to.at,
    cloneRange: () => ({ ...range, setEnd(node: any, at: number) { Object.assign(this, { endContainer: node, endOffset: at }); }, toString() { return from.node.data.slice(from.at, this.endContainer === from.node ? this.endOffset : undefined); }, getBoundingClientRect: () => box }),
  };
  return { isCollapsed: false, rangeCount: 1, getRangeAt: () => range, toString: () => shown };
}

beforeEach(() => {
  // The words before the selection, as a range from the message's start reads them.
  (globalThis as any).document = { createRange: () => ({ setStart() {}, setEnd(node: any, at: number) { Object.assign(this, { node, at }); }, toString() { return (this as any).node.data.slice(0, (this as any).at); } }) };
});
afterEach(() => {
  delete (globalThis as any).document;
  noteSelection(null, null);
  closePanel("t1");
});

test("a selection in one message quotes its words, where they start, its event and its chat", () => {
  const { node } = message("Rex is a fine name");
  const picked = pick(selection({ node, at: 6 }, { node, at: 14 }, " a fine "));
  expect(picked).toMatchObject({ thread: "t1", quote: { event: "a1", text: "a fine", offset: 7 }, box });
});

test("a selection that runs on into the next message quotes only the first one's part", () => {
  const first = message("Rex is a fine name");
  const next = message("Shorter ones", { event: "q2", tab: "t1", inMessages: true });
  const picked = pick(selection({ node: first.node, at: 9 }, { node: next.node, at: 7 }, "fine name\nShorter"));
  expect(picked?.quote).toEqual({ event: "a1", text: "fine name", offset: 9 });
});

test("nothing is picked outside a chat's messages, or with nothing selected", () => {
  const { node } = message("Rex", { event: "a1", tab: "t1", inMessages: false });
  expect(pick(selection({ node, at: 0 }, { node, at: 3 }, "Rex"))).toBeNull();
  const inMessages = message("Rex is");
  expect(pick(selection({ node: inMessages.node, at: 3 }, { node: inMessages.node, at: 4 }, " "))).toBeNull();
  expect(pick({ isCollapsed: true, rangeCount: 1 } as any)).toBeNull();
  expect(pick(null)).toBeNull();
});

test("the palette's command asks about the picked words, even after the palette took the caret", async () => {
  const store = createStore();
  const run = () => panelCommands.find((command) => command.id === "tangents.selection")!.run({ store, thread: "t1" }, "");
  expect(await run()).toBe("Select some words in a message first.");
  const { node } = message("Rex is a fine name");
  noteSelection(selection({ node, at: 0 }, { node, at: 3 }, "Rex"), null);
  // Focus in the palette's input moves the selection there.
  noteSelection(null, { nodeName: "INPUT" } as Element);
  await run();
  expect(panelOf("t1")).toMatchObject({ open: true, focus: true, quote: { event: "a1", text: "Rex", offset: 0 } });
  // A click elsewhere drops it.
  noteSelection(null, null);
  expect(await run()).toBe("Select some words in a message first.");
});

test("Alt+Shift+/ runs the same command", () => {
  const press = { code: "Slash", metaKey: false, ctrlKey: false, altKey: true, shiftKey: true };
  const bound = panelKeys.filter((binding) => matchesKeys(binding.keys, press, true));
  expect(bound.map((binding) => binding.command)).toEqual(["tangents.selection"]);
});
