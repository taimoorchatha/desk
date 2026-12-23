import { expect, test } from "bun:test";
import { parseFrontmatter } from "../../src/skills/frontmatter.ts";

test("plain, quoted and boolean values, and the body after the header", () => {
  const text = [
    "---",
    "name: greet",
    'description: "Says \\"hi\\" # not a comment"',
    "when_to_use: 'when it''s asked' ",
    "argument-hint: [name] # a comment",
    "disable-model-invocation: true",
    "user-invocable: False",
    "---",
    "Reply with hello.",
  ].join("\n");
  const { fields, body } = parseFrontmatter(text);
  expect(fields).toEqual({
    name: "greet",
    description: 'Says "hi" # not a comment',
    when_to_use: "when it's asked",
    "argument-hint": ["name"],
    "disable-model-invocation": true,
    "user-invocable": false,
  });
  expect(body).toBe("Reply with hello.");
});

test("flow and dash lists", () => {
  const text = ["---", "allowed-tools: [Read, 'Bash(git *)']", "paths:", "  - src/**", "- 'test/**'", "---", ""].join("\n");
  expect(parseFrontmatter(text).fields).toEqual({ "allowed-tools": ["Read", "Bash(git *)"], paths: ["src/**", "test/**"] });
});

test("| keeps the lines and > folds them, a blank line making a break", () => {
  const text = ["---", "description: |", "  First line.", "    indented", "summary: >-", "  one", "  two", "", "  three", "---", "body"].join("\n");
  expect(parseFrontmatter(text).fields).toEqual({ description: "First line.\n  indented", summary: "one two\nthree" });
});

test("a nested map such as metadata is skipped and the keys after it still read", () => {
  const text = ["---", "metadata:", "  author: someone", "  version: 2", "name: kept", "---", "x"].join("\n");
  expect(parseFrontmatter(text).fields).toEqual({ name: "kept" });
});

test("a header that doesn't parse gives no fields but still drops the header from the body", () => {
  const text = ["---", "name: broken", "this is not yaml", "---", "The body."].join("\n");
  expect(parseFrontmatter(text)).toEqual({ fields: {}, body: "The body." });
});

test("no header, or one never closed, leaves the whole text as the body", () => {
  expect(parseFrontmatter("Just text.\n")).toEqual({ fields: {}, body: "Just text.\n" });
  expect(parseFrontmatter("---\nname: x\nno end")).toEqual({ fields: {}, body: "---\nname: x\nno end" });
});

test("CRLF line ends, a byte-order mark and a __proto__ key", () => {
  const { fields, body } = parseFrontmatter("\uFEFF---\r\nname: win\r\n__proto__: x\r\n---\r\nbody\r\n");
  expect(fields).toEqual({ name: "win" });
  expect(Object.getPrototypeOf(fields)).toBe(Object.prototype);
  expect(body).toBe("body\n");
});

// A repository's SKILL.md is parsed before trust is checked, on desk's one
// event loop, so a hostile header at the 256 KB cap must still parse at once.
// Each shape once took seconds to minutes with a backtracking pattern.
test("a hostile 256 KB header parses in well under a second", () => {
  const size = 256 * 1024;
  const shapes = [
    // A long run of spaces in a value.
    `---\ndescription: a${" ".repeat(size)}b\n---\nbody\n`,
    // The same, with a lone carriage return the key line can't match.
    `---\ndescription:${" ".repeat(size)}a\rb\n---\nbody\n`,
    // Spaces in a list item, which strips comments too.
    `---\npaths: [a${" ".repeat(size)}b]\n---\nbody\n`,
    // Blank lines inside block text.
    `---\ndescription: |\n  a${"\n".repeat(size)}  b\n---\nbody\n`,
  ];
  for (const text of shapes) {
    const started = performance.now();
    parseFrontmatter(text);
    expect(performance.now() - started).toBeLessThan(1000);
  }
});

test("comments still come off after the linear rewrite, and trailing blank block lines go", () => {
  const text = ["---", "argument-hint: Fix issue   # the number", "keep: a#b", "notes: |", "  first", "", "  second", "", "", "---", "b"].join("\n");
  expect(parseFrontmatter(text).fields).toEqual({ "argument-hint": "Fix issue", keep: "a#b", notes: "first\n\nsecond" });
});
