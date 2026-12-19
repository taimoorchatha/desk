// The quoted words marked in their message while their /btw is open: found
// by matching the message's text, and unmarked when the panel closes.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, useRef } from "react";
import { quoteRange, useQuoteHighlight } from "../../src/web/packages/tangents/highlight.ts";
import type { BtwQuote } from "../../src/types.ts";
import { installDom } from "./dom.ts";


// a1's reply, its words split over two text nodes as markdown renders them,
// beside q1's message; each with its hidden mark.
function messages() {
  const bold: any = { nodeType: 3, data: "Rex" };
  const rest: any = { nodeType: 3, data: " is a fine name" };
  const reply = { nodeType: 1, childNodes: [{ nodeType: 1, childNodes: [bold] }, rest] };
  const question = { nodeType: 1, childNodes: [{ nodeType: 3, data: "Pick a pet name" }] };
  const holding = (root: object) => ({ closest: () => ({ querySelector: () => root }) });
  const marks = [
    { dataset: { btwEvent: "q1" }, ...holding(question) },
    { dataset: { btwEvent: "a1" }, ...holding(reply) },
  ];
  const scope: any = { querySelectorAll: (selector: string) => (selector === ".messages [data-btw-event]" ? marks : []) };
  return { scope, bold, rest };
}

let highlights: Map<string, Set<unknown>>;
let dom: ReturnType<typeof installDom>;
beforeEach(() => {
  dom = installDom();
  (document as any).createRange = () => {
    const range: any = { setStart: (node: any, at: number) => (range.start = { node, at }), setEnd: (node: any, at: number) => (range.end = { node, at }) };
    return range;
  };
  highlights = new Map();
  Object.assign(globalThis, { CSS: { highlights }, Highlight: Set });
});
afterEach(() => {
  dom.uninstall();
  delete (globalThis as any).CSS;
  delete (globalThis as any).Highlight;
});

test("the quote's range runs across the text nodes that hold it, nearest where it was picked", () => {
  const { scope, bold, rest } = messages();
  const range: any = quoteRange(scope, { event: "a1", text: "Rex is a", offset: 0 });
  expect(range.start).toEqual({ node: bold, at: 0 });
  expect(range.end).toEqual({ node: rest, at: 5 });
});

test("a message that no longer holds the quote, or isn't shown, marks nothing", () => {
  const { scope } = messages();
  expect(quoteRange(scope, { event: "a1", text: "Fido" })).toBeNull();
  expect(quoteRange(scope, { event: "gone", text: "Rex" })).toBeNull();
});

test("the mark is there while the question is open and goes when it closes", async () => {
  const { scope } = messages();
  function Panel({ quote }: { quote?: BtwQuote }) {
    const ref = useRef<HTMLElement>({ parentElement: scope } as any);
    useQuoteHighlight(ref, quote);
    return null;
  }
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<Panel quote={{ event: "a1", text: "fine" }} />));
  expect([...highlights.get("btw-quote")!].map((range: any) => range.start.node.data)).toEqual([" is a fine name"]);
  await act(async () => root.render(<Panel quote={undefined} />));
  expect(highlights.get("btw-quote")!.size).toBe(0);
  await act(async () => root.render(<Panel quote={{ event: "q1", text: "pet" }} />));
  await act(async () => root.unmount());
  expect(highlights.get("btw-quote")!.size).toBe(0);
});
