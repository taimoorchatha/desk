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
  expect(parseFrontmatter("---\nname: a\nbody")).toEqual({ fields: new Map(), body: "---\nname: a\nbody", parsed: false, unreadable: [] });
  expect(parseFrontmatter("Just a prompt.")).toEqual({ fields: new Map(), body: "Just a prompt.", parsed: true, unreadable: [] });
});

test("a key named __proto__ is an ordinary entry, and Windows line ends read the same", () => {
  const { fields } = parseFrontmatter("---\r\n__proto__: x\r\nname: a\r\n---\r\n");
  expect(fields.get("__proto__")).toBe("x");
  expect(fields.get("name")).toBe("a");
});

// Claude Code reads these as YAML does; a misread limit fails open.
test("a comment after a quoted value or a list item, and a flow list over two lines, read as YAML reads them", () => {
  const text = [
    "---",
    'disallowedTools: "Write, Edit, Bash" # never change files',
    "permissionMode: 'plan' # read-only",
    "tools:",
    "  - Read # to look",
    "  - 'Grep' # to search",
    "skills: [a,",
    "  b] # two",
    "---",
  ].join("\n");
  const { fields, unreadable } = parseFrontmatter(text);
  expect(Object.fromEntries(fields)).toEqual({ disallowedTools: "Write, Edit, Bash", permissionMode: "plan", tools: ["Read", "Grep"], skills: ["a", "b"] });
  expect(unreadable).toEqual([]);
});

test("a value desk can't read keeps its key, as empty, and is named unreadable", () => {
  const text = ["---", 'a: "never closed', "b: [x, y", "c: 'q' trailing", "mcpServers:", "  github:", "    command: gh", "---"].join("\n");
  const { fields, unreadable } = parseFrontmatter(text);
  expect(Object.fromEntries(fields)).toEqual({ a: "", b: "", c: "", mcpServers: "" });
  expect(unreadable).toEqual(["a", "b", "c", "mcpServers"]);
});
