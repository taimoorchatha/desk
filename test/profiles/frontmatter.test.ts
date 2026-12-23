// The agent file's YAML header, read by desk's small parser.
import { expect, test } from "bun:test";
import { parseFrontmatter } from "../../src/profiles/frontmatter.ts";

test("each value form: plain, quoted, both lists, block text, and a comment", () => {
  const text = [
    "---",
    "name: code-reviewer",
    'description: "Reviews \\"diffs\\"\\nfor bugs"',
    "model: 'it''s sonnet'",
    "tools: [Read, 'Grep', Bash]",
    "disallowedTools:",
    "  - Write",
    "  - Edit",
    "effort: high # the owner's pick",
    "kept: |",
    "  line one",
    "  line two",
    "folded: >",
    "  one",
    "  two",
    "",
    "  three",
    "---",
    "You review code.",
  ].join("\n");
  const { fields, body, parsed } = parseFrontmatter(text);
  expect(parsed).toBe(true);
  expect(Object.fromEntries(fields)).toEqual({
    name: "code-reviewer",
    description: 'Reviews "diffs"\nfor bugs',
    model: "it's sonnet",
    tools: ["Read", "Grep", "Bash"],
    disallowedTools: ["Write", "Edit"],
    effort: "high",
    kept: "line one\nline two",
    folded: "one two\nthree",
  });
  expect(body).toBe("You review code.");
});

test("a nested map reads as empty and the keys after it still read", () => {
  const text = "---\nname: a\nmcpServers:\n  github:\n    command: gh\ndescription: b\n---\nbody";
  expect(Object.fromEntries(parseFrontmatter(text).fields)).toEqual({ name: "a", mcpServers: "", description: "b" });
});

test("a header that never closes parses as nothing; no header is all body", () => {
  expect(parseFrontmatter("---\nname: a\nbody")).toEqual({ fields: new Map(), body: "---\nname: a\nbody", parsed: false });
  expect(parseFrontmatter("Just a prompt.")).toEqual({ fields: new Map(), body: "Just a prompt.", parsed: true });
});

test("a key named __proto__ is an ordinary entry, and Windows line ends read the same", () => {
  const { fields } = parseFrontmatter("---\r\n__proto__: x\r\nname: a\r\n---\r\n");
  expect(fields.get("__proto__")).toBe("x");
  expect(fields.get("name")).toBe("a");
});
