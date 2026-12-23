// The YAML header of a Claude Code agent file, read by a small parser of
// desk's own (docs/spec/m5a.md, "Frontmatter"): a YAML dependency needs the
// owner's approval, and Bun's YAML would put a Bun API outside its modules.
// It reads `key: value` with plain or quoted values, `[a, b]` lists, `- item`
// lists and `|` or `>` block text. Anything else, such as a nested map, reads
// as "", so a caller still sees the key. A header that doesn't close gives no
// fields, as in Claude Code.
export type Fields = Map<string, string | string[]>;
export type Parsed = { fields: Fields; body: string; parsed: boolean };

const KEY_LINE = /^([A-Za-z_][\w-]*):(.*)$/;
const ESCAPES = new Map([["n", "\n"], ["t", "\t"]]);
const LIST_ITEM = /^\s+-\s+(.*)$|^-\s+(.*)$/;

export function parseFrontmatter(text: string): Parsed {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return { fields: new Map(), body: text, parsed: true };
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
  if (end === -1) return { fields: new Map(), body: text, parsed: false };
  const body = lines.slice(end + 1).join("\n");
  return { fields: readFields(lines.slice(1, end)), body, parsed: true };
}

function readFields(lines: string[]): Fields {
  const fields: Fields = new Map();
  let i = 0;
  while (i < lines.length) {
    const match = KEY_LINE.exec(lines[i]!);
    i++;
    if (!match) continue;
    const key = match[1]!;
    const value = withoutComment(match[2]!.trim());
    // What follows a key is its block: the lines indented under it, or `- item` lines.
    const block: string[] = [];
    while (i < lines.length && isUnder(lines[i]!)) block.push(lines[i++]!);
    const isBlockText = value === "|" || value === ">" || /^[|>][+-]$/.test(value);
    if (isBlockText) fields.set(key, blockText(block, value.startsWith(">")));
    else if (value === "") {
      const items = block.map((line) => LIST_ITEM.exec(line)).filter((item) => item !== null);
      // A nested map, or nothing at all, has no value, but the key is there.
      const isList = items.length > 0 && items.length === block.filter((line) => line.trim() !== "").length;
      fields.set(key, isList ? items.map((item) => unquote((item[1] ?? item[2]!).trim())) : "");
    } else if (value.startsWith("[") && value.endsWith("]")) fields.set(key, splitList(value.slice(1, -1)));
    else fields.set(key, unquote(value));
  }
  return fields;
}

function isUnder(line: string): boolean {
  return line.trim() === "" || /^\s/.test(line) || /^-\s/.test(line);
}

// `|` keeps the lines; `>` folds them into one, a blank line making a new one.
function blockText(block: string[], folded: boolean): string {
  const filled = block.filter((line) => line.trim() !== "");
  const indent = Math.min(...filled.map((line) => line.length - line.trimStart().length));
  const lines = block.map((line) => line.slice(indent).trimEnd());
  while (lines.at(-1) === "") lines.pop();
  if (!folded) return lines.join("\n");
  return lines.join("\n").replace(/([^\n])\n(?=[^\n])/g, "$1 ").replace(/\n\n/g, "\n");
}

function splitList(inner: string): string[] {
  return inner
    .split(",")
    .map((item) => unquote(item.trim()))
    .filter((item) => item !== "");
}

// A ` #` starts a comment in a plain value, never inside quotes.
function withoutComment(value: string): string {
  if (value.startsWith('"') || value.startsWith("'")) return value;
  const at = value.search(/\s#/);
  return at === -1 ? value : value.slice(0, at).trimEnd();
}

function unquote(value: string): string {
  const isDouble = value.length >= 2 && value.startsWith('"') && value.endsWith('"');
  const isSingle = value.length >= 2 && value.startsWith("'") && value.endsWith("'");
  if (isSingle) return value.slice(1, -1).replaceAll("''", "'");
  if (!isDouble) return value;
  return value.slice(1, -1).replace(/\\(["\\nt])/g, (_, char: string) => ESCAPES.get(char) ?? char);
}
