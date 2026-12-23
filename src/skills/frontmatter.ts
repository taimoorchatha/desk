// The YAML header of a SKILL.md, read with a small parser of desk's own
// (docs/spec/m5a.md, "Frontmatter"): a YAML dependency needs the owner's
// approval, and Bun's YAML would put a Bun API outside the modules allowed
// one. It reads `key: value` (plain, quoted, `true`/`false`), `[a, b]` and
// `- item` lists, and `|` or `>` block text. A nested map is skipped. Any
// other top-level line means the header doesn't parse, and, as in Claude
// Code, the skill then loads with no fields.
export type FieldValue = string | boolean | string[];
export type Frontmatter = { fields: Record<string, FieldValue>; body: string };

// Every pattern here is linear: a repository's SKILL.md is parsed before
// trust is checked, on desk's one event loop, and a backtracking pattern on a
// long run of spaces once stalled it for over a minute.
const KEY_LINE = /^([A-Za-z_][\w-]*):(\s.*)?$/;
const BLOCK = /^([|>])[-+]?$/;

// A `#` after whitespace starts a comment, as in YAML.
function withoutComment(value: string): string {
  const at = value.search(/\s#/);
  return at === -1 ? value : value.slice(0, at).trimEnd();
}

function unquote(value: string): string {
  const isDouble = value.length >= 2 && value.startsWith('"') && value.endsWith('"');
  if (isDouble) return value.slice(1, -1).replace(/\\(["\\n])/g, (_, char: string) => (char === "n" ? "\n" : char));
  const isSingle = value.length >= 2 && value.startsWith("'") && value.endsWith("'");
  if (isSingle) return value.slice(1, -1).replaceAll("''", "'");
  return withoutComment(value);
}

function scalar(given: string): FieldValue {
  const isQuoted = given.startsWith('"') || given.startsWith("'");
  const value = isQuoted ? given : withoutComment(given);
  const lower = value.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  const isFlowList = value.startsWith("[") && value.endsWith("]");
  if (isFlowList) {
    const inner = value.slice(1, -1).trim();
    return inner === "" ? [] : inner.split(",").map((item) => unquote(item.trim()));
  }
  return unquote(value);
}

// `|` keeps the lines; `>` folds them into one, a blank line making a break.
function blockText(lines: string[], style: string): string {
  const indents = lines.filter((line) => line.trim() !== "").map((line) => line.length - line.trimStart().length);
  const cut = Math.min(...indents);
  const joined = lines.map((line) => line.slice(cut)).join("\n");
  let end = joined.length;
  while (end > 0 && joined[end - 1] === "\n") end--;
  const kept = joined.slice(0, end);
  if (style === "|") return kept;
  return kept.split(/\n{2,}/).map((paragraph) => paragraph.replace(/\n/g, " ")).join("\n");
}

// Blank, indented and `- item` lines belong to the key above them.
function belongsToKey(line: string): boolean {
  const isIndented = /^\s/.test(line);
  return line.trim() === "" || isIndented || line.startsWith("- ");
}

function parseHeader(lines: string[]): Record<string, FieldValue> | undefined {
  const fields: Record<string, FieldValue> = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    i++;
    const isSkippable = line.trim() === "" || line.trimStart().startsWith("#");
    if (isSkippable) continue;
    const match = KEY_LINE.exec(line);
    if (!match) return undefined;
    const key = match[1]!;
    const value = (match[2] ?? "").trim();
    const nested: string[] = [];
    while (i < lines.length && belongsToKey(lines[i]!)) nested.push(lines[i++]!);
    // Assigning it would change the object's prototype, not add a field.
    if (key === "__proto__") continue;
    const block = BLOCK.exec(value);
    if (block) {
      fields[key] = blockText(nested, block[1]!);
      continue;
    }
    if (value !== "") {
      fields[key] = scalar(value);
      continue;
    }
    const items = nested.filter((each) => each.trim() !== "");
    const isList = items.length > 0 && items.every((each) => each.trimStart().startsWith("- "));
    // A key with nothing under it, or a map under it, such as metadata, is skipped.
    if (isList) fields[key] = items.map((each) => unquote(each.trimStart().slice(2).trim()));
  }
  return fields;
}

export function parseFrontmatter(text: string): Frontmatter {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const hasHeader = lines[0]?.trimEnd() === "---";
  if (!hasHeader) return { fields: {}, body: text };
  const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === "---");
  if (end === -1) return { fields: {}, body: text };
  const body = lines.slice(end + 1).join("\n");
  return { fields: parseHeader(lines.slice(1, end)) ?? {}, body };
}
