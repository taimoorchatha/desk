// What a right-click was on: the browser's menu stays for Shift, scripted
// clicks, text fields, terminals and anything unmarked; otherwise the
// innermost of a selection, a link and the marked element wins.
import { expect, test } from "bun:test";
import { pickTarget, selectedUnder, type Click } from "../../src/web/packages/context/targets.ts";

// Just enough of an element: attributes, a parent, and closest() for the
// selectors targets.ts asks for.
class El {
  parent: El | null = null;
  isContentEditable = false;
  constructor(public nodeName: string, public attrs: Record<string, string> = {}) {}
  add(child: El): El {
    child.parent = this;
    return child;
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  closest(selector: string): El | null {
    for (let node: El | null = this; node; node = node.parent) if (matches(node, selector)) return node;
    return null;
  }
}

function matches(node: El, selector: string): boolean {
  if (selector === "a[href]") return node.nodeName === "A" && "href" in node.attrs;
  const name = selector.match(/^\[([\w-]+)\]$/)![1]!;
  return name in node.attrs;
}

const click = (target: El, extra: Partial<Click> = {}): Click => ({ shiftKey: false, isTrusted: true, target: target as never, ...extra });

function message() {
  const pane = new El("DIV", { "data-menu": "pane", "data-leaf": "l1" });
  const msg = pane.add(new El("DIV", { "data-menu": "message", "data-thread": "t1", "data-event": "e1" }));
  const text = msg.add(new El("P"));
  return { pane, msg, text };
}

test("the nearest marked element is the target, with only its ids", () => {
  const { msg, text } = message();
  const picked = pickTarget(click(text), "");
  expect(picked?.target).toEqual({ kind: "message", thread: "t1", event: "e1" });
  expect(picked?.element).toBe(msg as never);
  expect(picked?.within).toBeUndefined();
});

test("each kind of mark gives its target, and a mark missing an id gives none", () => {
  const chat = new El("DIV", { "data-menu": "chat", "data-thread": "t9" });
  const tab = new El("BUTTON", { "data-menu": "tab", "data-tab": "terminal:x", "data-leaf": "l2" });
  const empty = new El("DIV", { "data-menu": "pane", "data-leaf": "" });
  const tool = new El("DIV", { "data-menu": "tool", "data-thread": "t1", "data-event": "e5" });
  expect(pickTarget(click(chat), "")?.target).toEqual({ kind: "chat", thread: "t9" });
  expect(pickTarget(click(tab), "")?.target).toEqual({ kind: "tab", key: "terminal:x", leaf: "l2" });
  expect(pickTarget(click(empty), "")?.target).toEqual({ kind: "pane", leaf: "" });
  expect(pickTarget(click(tool), "")?.target).toEqual({ kind: "tool", thread: "t1", event: "e5" });
  expect(pickTarget(click(new El("DIV", { "data-menu": "chat" })), "")).toBeNull();
  expect(pickTarget(click(new El("DIV", { "data-menu": "settings" })), "")).toBeNull();
});

test("the browser keeps its menu: Shift, a scripted click, a text field, a terminal, nothing marked", () => {
  const { msg, text } = message();
  expect(pickTarget(click(text, { shiftKey: true }), "")).toBeNull();
  expect(pickTarget(click(text, { isTrusted: false }), "")).toBeNull();
  const input = msg.add(new El("TEXTAREA"));
  expect(pickTarget(click(input), "")).toBeNull();
  const editable = msg.add(new El("DIV"));
  editable.isContentEditable = true;
  expect(pickTarget(click(editable), "")).toBeNull();
  const screen = msg.add(new El("DIV", { "data-desk-terminal": "" })).add(new El("CANVAS"));
  expect(pickTarget(click(screen), "")).toBeNull();
  expect(pickTarget(click(new El("DIV")), "")).toBeNull();
  expect(pickTarget({ shiftKey: false, isTrusted: true, target: null }, "")).toBeNull();
});

test("a selection inside a mark wins, and carries the message around it", () => {
  const { msg, text } = message();
  const picked = pickTarget(click(text), "some words");
  expect(picked?.target).toEqual({ kind: "selection", text: "some words" });
  expect(picked?.within?.target).toEqual({ kind: "message", thread: "t1", event: "e1" });
  expect(picked?.within?.element).toBe(msg as never);
});

test("a selection outside any mark leaves the browser's menu", () => {
  expect(pickTarget(click(new El("P")), "some words")).toBeNull();
});

test("an http or https link inside a mark is the target, within its message", () => {
  const { msg } = message();
  const link = msg.add(new El("A", { href: "https://example.com/a?b=1" }));
  const word = link.add(new El("STRONG"));
  const picked = pickTarget(click(word), "");
  expect(picked?.target).toEqual({ kind: "link", href: "https://example.com/a?b=1" });
  expect(picked?.element).toBe(link as never);
  expect(picked?.within?.target.kind).toBe("message");
});

test("javascript:, data: and unparsable links are no link target", () => {
  for (const href of ["javascript:alert(1)", "data:text/html,<b>x</b>", "http://[bad"]) {
    const { msg } = message();
    const link = msg.add(new El("A", { href }));
    expect(pickTarget(click(link), "")?.target.kind).toBe("message");
  }
});

test("desk's own #t- and relative links are no link target, so a chat row gets only its items", () => {
  for (const href of ["#t-abc", "/settings", "other"]) {
    const row = new El("LI", { "data-menu": "chat", "data-thread": "abc" });
    const name = row.add(new El("A", { href }));
    expect(pickTarget(click(name), "")?.target).toEqual({ kind: "chat", thread: "abc" });
  }
});

test("a link around the mark, not inside it, is no link target", () => {
  const link = new El("A", { href: "https://example.com" });
  const chat = link.add(new El("DIV", { "data-menu": "chat", "data-thread": "t1" }));
  expect(pickTarget(click(chat), "")?.target.kind).toBe("chat");
});

test("only words selected before the press, and under the pointer, count", () => {
  const under = { toString: () => "hello", containsNode: () => true };
  const elsewhere = { toString: () => "hello", containsNode: () => false };
  const target = new El("P") as never;
  expect(selectedUnder(under, "hello", target)).toBe("hello");
  // The browser selected the word as the button went down: not the owner's selection.
  expect(selectedUnder(under, "", target)).toBe("");
  expect(selectedUnder(elsewhere, "hello", target)).toBe("");
  expect(selectedUnder({ toString: () => "  ", containsNode: () => true }, "  ", target)).toBe("");
  expect(selectedUnder(null, "hello", target)).toBe("");
});
