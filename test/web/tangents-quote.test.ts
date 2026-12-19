// A /btw's quote read back: found in the message as shown, shown apart from
// the question, and shortened for its chip.
import { expect, test } from "bun:test";
import { findQuote, questionOf, quoteOf, shortQuote } from "../../src/web/packages/tangents/quote.ts";
import type { StoredEvent } from "../../src/types.ts";

test("a quote is found whatever its whitespace, nearest where it was picked", () => {
  const shown = "Rex is fine.Rex is short.";
  expect(findQuote(shown, "Rex is", 0)).toEqual({ start: 0, end: 6 });
  expect(findQuote(shown, "Rex is", 14)).toEqual({ start: 12, end: 18 });
  // The selection's text broke the line where the page's text didn't.
  expect(findQuote(shown, "fine.\nRex", 0)).toEqual({ start: 7, end: 15 });
  expect(findQuote("a  b", "a b")).toEqual({ start: 0, end: 4 });
});

test("a quote no longer in the message, or only whitespace, is not found", () => {
  expect(findQuote("[redacted]", "Rex is")).toBeNull();
  expect(findQuote("Rex", " \n ")).toBeNull();
});

test("the question shows without the quote the route put before it", () => {
  const quote = { event: "a1", text: "one\ntwo" };
  expect(questionOf("About this part:\n> one\n> two\n\nwhy?", quote)).toBe("why?");
  // Text that doesn't start with this quote shows whole.
  expect(questionOf("[redacted]", quote)).toBe("[redacted]");
});

test("a chip shows the quote's first words on one line", () => {
  expect(shortQuote("Rex is\na fine name")).toBe("Rex is a fine name");
  expect(shortQuote("x".repeat(60))).toBe(`${"x".repeat(39)}…`);
});

test("a side question's quote is on its first question", () => {
  const asked = (data: object) => ({ type: "msg.user", data }) as StoredEvent;
  const quote = { event: "a1", text: "Rex" };
  expect(quoteOf([{ type: "thread.created" } as StoredEvent, asked({ text: "q", quote }), asked({ text: "more" })])).toEqual(quote);
  expect(quoteOf([asked({ text: "q" }), asked({ text: "more", quote })])).toBeUndefined();
});
