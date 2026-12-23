// The YAML header of a Claude Code agent file, read by a small parser of
// desk's own (docs/spec/m5a.md, "Frontmatter"): a YAML dependency needs the
// owner's approval, and Bun's YAML would put a Bun API outside its modules.
// It reads `key: value` with plain or quoted values, `[a, b]` lists, `- item`
// lists and `|` or `>` block text. Anything else, such as a nested map, reads
// as "", so a caller still sees the key, and the key is named in unreadable,
// so a caller can refuse a limit it couldn't read rather than drop it. A
// header that doesn't close gives no fields, as in Claude Code.
export type Fields = Map<string, string | string[]>;
export type Parsed = { fields: Fields; body: string; parsed: boolean; unreadable: string[] };

const KEY_LINE = /^([A-Za-z_][\w-]*):(.*)$/;
const ESCAPES = new Map([["n", "\n"], ["t", "\t"]]);
const LIST_ITEM = /^\s+-\s+(.*)$|^-\s+(.*)$/;

export function parseFrontmatter(text: string): Parsed {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return { fields: new Map(), body: text, parsed: true, unreadable: [] };
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
  if (end === -1) return { fields: new Map(), body: text, parsed: false, unreadable: [] };
  const body = lines.slice(end + 1).join("\n");
  return { ...readFields(lines.slice(1, end)), body, parsed: true };
}

function readFields(lines: string[]): { fields: Fields; unreadable: string[] } {
  const fields: Fields = new Map();
  const unreadable: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const match = KEY_LINE.exec(lines[i]!);
    i++;
    if (!match) continue;
    const key = match[1]!;
    const raw = match[2]!.trim();
    // What follows a key is its block: the lines indented under it, or `- item` lines.
    const block: string[] = [];
    while (i < lines.length && isUnder(lines[i]!)) block.push(lines[i++]!);
    const read = readValue(raw, block);
    fields.set(key, read ?? "");
    if (read === undefined) unreadable.push(key);
  }
  return { fields, unreadable };
}

// undefined: a value desk can't read, such as a nested map or an unclosed quote.
function readValue(raw: string, block: string[]): string | string[] | undefined {
  const isQuoted = raw.startsWith('"') || raw.startsWith("'");
  if (isQuoted) return scalar(raw);
  if (raw.startsWith("[")) return flowList([raw, ...block.map((line) => line.trim())].join(" "));
  const value = withoutComment(raw);
  const isBlockText = value === "|" || value === ">" || /^[|>][+-]$/.test(value);
  if (isBlockText) return blockText(block, value.startsWith(">"));
  if (value !== "") return value;
  const filled = block.filter((line) => line.trim() !== "");
  // Nothing at all has no value, but the key is there.
  if (filled.length === 0) return "";
  const items = filled.map((line) => LIST_ITEM.exec(line));
  if (items.some((item) => item === null)) return undefined;
  const values = items.map((item) => scalar((item![1] ?? item![2]!).trim()));
  return values.some((value) => value === undefined) ? undefined : (values as string[]);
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

// `[a, b]`, on one line or over several, with an optional comment after the `]`.
function flowList(text: string): string[] | undefined {
  const close = text.indexOf("]");
  if (close === -1) return undefined;
  const rest = text.slice(close + 1);
  const isComment = rest.trim() === "" || /^\s+#/.test(rest);
  if (!isComment) return undefined;
  const items = text
    .slice(1, close)
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "")
    .map(scalar);
  return items.some((item) => item === undefined) ? undefined : (items as string[]);
}

// One value: quoted, with an optional comment after the closing quote, or plain.
function scalar(value: string): string | undefined {
  const isQuoted = value.startsWith('"') || value.startsWith("'");
  if (!isQuoted) return withoutComment(value);
  const close = closingQuote(value);
  if (close === -1) return undefined;
  const rest = value.slice(close + 1);
  const isComment = rest.trim() === "" || /^\s+#/.test(rest);
  return isComment ? unquote(value.slice(0, close + 1)) : undefined;
}

// Inside double quotes a backslash escapes; inside single quotes '' is a quote.
function closingQuote(value: string): number {
  const quote = value[0]!;
  for (let i = 1; i < value.length; i++) {
    const char = value[i]!;
    if (quote === '"' && char === "\\") i++;
    else if (quote === "'" && char === "'" && value[i + 1] === "'") i++;
    else if (char === quote) return i;
  }
  return -1;
}

// A ` #` starts a comment in a plain value.
function withoutComment(value: string): string {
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
