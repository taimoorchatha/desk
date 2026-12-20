// Finds secrets in imported transcript text (docs/spec/import.md, decision 7).
// Old transcripts hold what tools printed, so every text field passes through
// scanSecrets before it is written. A pattern list misses things; the long-string
// check and desk's own Redact are the backstop.

export type SecretMode = "replace" | "flag";

export type SecretFinding = {
  kind: string;
  /** Safe to show in a dry run: a public prefix, "…" and the length. Never the value. */
  mask: string;
  length: number;
  /** Offset of the match in the text as it was given. */
  start: number;
  /** False for flag mode and for long random strings, which are never replaced. */
  replaced: boolean;
};

type Rule = {
  kind: string;
  pattern: RegExp;
  /** How many leading characters of the match are a public prefix (like "sk-ant-"). */
  shownChars: number;
};

// A prefix must not match in the middle of a word, so "task-management-configuration-file"
// is not read as an "sk-" key. A JSON newline escape (backslash then n, r or t) and a
// URL-encoded byte (%3D) end a word: transcripts store tool input as JSON text.
const NOT_AFTER_WORD = "(?:(?<![A-Za-z0-9_-])|(?<=\\\\[nrt])|(?<=%[0-9A-Fa-f]{2}))";

// A secret's name, then = or :, then its value. The name tail is capped at 40 so a long
// run of keywords scans in linear time. A quoted value is taken whole (it may hold
// spaces) before falling back to one word.
const ASSIGNMENT =
  "(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY)[A-Z_]{0,40}[\"']?\\s*[=:]\\s*(?!\\[redacted)(\"[^\"\\n]{6,}\"|'[^'\\n]{6,}'|\\S{8,})";

// Order matters: when two rules match overlapping text, the earlier rule wins.
// A rule with a capture group replaces only that group (the value, not its name).
const RULES: Rule[] = [
  {
    kind: "private key",
    // Bounded name words (so "BEGIN PGP PRIVATE KEY BLOCK" counts) keep the two runs from
    // backtracking against each other. The END search stops at the next BEGIN. With no END
    // line, only a key body that starts on the next line goes, so a header that is merely
    // mentioned in prose leaves the prose alone.
    pattern:
      /-----BEGIN [A-Z ]{0,40}PRIVATE KEY[A-Z ]{0,20}-----(?:(?:(?!-----BEGIN )[\s\S])*?-----END [A-Z ]{0,40}PRIVATE KEY[A-Z ]{0,20}-----|(?:[ \t]*(?:\r?\n|\\n)[A-Za-z0-9+/=\s\\]*)?)/g,
    shownChars: 0,
  },
  { kind: "anthropic key", pattern: new RegExp(`${NOT_AFTER_WORD}sk-ant-[A-Za-z0-9_-]{20,}`, "g"), shownChars: 7 },
  { kind: "openai key", pattern: new RegExp(`${NOT_AFTER_WORD}sk-(?:proj-)?[A-Za-z0-9_-]{20,}`, "g"), shownChars: 3 },
  { kind: "aws access key", pattern: /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g, shownChars: 4 },
  {
    // Also matches the SecretAccessKey name in the JSON that `aws sts` prints.
    kind: "aws secret key",
    pattern: /(?:aws_)?secret_?access_?key["']?\s*[=:]\s*["']?([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/gi,
    shownChars: 0,
  },
  {
    kind: "aws session token",
    pattern: /(?:aws_)?session_?token["']?\s*[=:]\s*["']?([A-Za-z0-9/+=]{100,})/gi,
    shownChars: 0,
  },
  { kind: "github token", pattern: new RegExp(`${NOT_AFTER_WORD}gh[pousr]_[A-Za-z0-9]{36,}`, "g"), shownChars: 4 },
  { kind: "github token", pattern: new RegExp(`${NOT_AFTER_WORD}github_pat_[A-Za-z0-9_]{50,}`, "g"), shownChars: 11 },
  { kind: "slack token", pattern: new RegExp(`${NOT_AFTER_WORD}xox[abprs]-[A-Za-z0-9-]{10,}`, "g"), shownChars: 5 },
  { kind: "stripe key", pattern: new RegExp(`${NOT_AFTER_WORD}sk_live_[A-Za-z0-9]{16,}`, "g"), shownChars: 8 },
  { kind: "google key", pattern: new RegExp(`${NOT_AFTER_WORD}AIza[0-9A-Za-z_-]{35}`, "g"), shownChars: 4 },
  {
    kind: "jwt",
    pattern: new RegExp(`${NOT_AFTER_WORD}eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]+`, "g"),
    shownChars: 3,
  },
  {
    // Before the assignment rule, so DATABASE_URL=postgres://user:pass@host loses only the
    // password. The scheme starts a word and both runs are capped, so the scan stays linear.
    kind: "password in url",
    pattern: /(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]{0,30}:\/\/[^/\s:@]{1,200}:([^@\s/]{3,200})@/gi,
    shownChars: 0,
  },
  {
    // The "[redacted" lookahead keeps a second pass over already-replaced text from matching again.
    kind: "secret assignment",
    pattern: new RegExp(ASSIGNMENT, "g"),
    shownChars: 0,
  },
];

// Memory notes and observer lines are prose ("staging password: …", "db_password = …",
// "the password is …"), so where desk refuses a save or scrubs an observation, names
// match in any letter case and "<name> is <value>" counts. Not for import's replace
// mode: there lowercase names are code (tokenizer = …, const token = z.string()), and
// replacing them would overwrite a transcript desk may hold the only copy of, and
// change the hash a re-import compares, so every such chat would be copied again.
const PROSE_RULES: Rule[] = [
  { kind: "secret assignment", pattern: new RegExp(ASSIGNMENT, "gi"), shownChars: 0 },
  {
    // "The staging password is Hunter2Hunter2!". Only a value with both letters and digits,
    // so "the token is regenerated weekly" stays a note.
    kind: "secret assignment",
    pattern: /(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API[_ ]?KEY)\s+is\s+(?!\[redacted)((?=\S*[A-Za-z])(?=\S*[0-9])\S{8,})/gi,
    shownChars: 0,
  },
];

const LONG_STRING = /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{32,}(?![A-Za-z0-9+/_-])/g;
// Hex hashes top out at 4 bits a character. A string of n characters carries at most
// log2(n) bits a character, so a random 32-character token averages only about 4.4.
const LONG_STRING_MIN_ENTROPY = 4.2;

type Range = { start: number; end: number; kind: string; shownChars: number; replaced: boolean };

function entropyBitsPerChar(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

function looksRandom(s: string): boolean {
  const mixesCases = /[a-z]/.test(s) && /[A-Z]/.test(s) && /[0-9]/.test(s);
  return mixesCases && entropyBitsPerChar(s) >= LONG_STRING_MIN_ENTROPY;
}

function collectRanges(text: string, rules: Rule[]): Range[] {
  const found: Range[] = [];
  // One byte per character, so an overlap check costs the match length, not the findings so far.
  const covered = new Uint8Array(text.length);
  const overlapsAny = (start: number, end: number) => covered.subarray(start, end).includes(1);
  const add = (range: Range) => {
    covered.fill(1, range.start, range.end);
    found.push(range);
  };
  for (const rule of rules) {
    for (const m of text.matchAll(new RegExp(rule.pattern.source, rule.pattern.flags + "d"))) {
      const [start, end] = m.indices![1] ?? m.indices![0]!;
      if (overlapsAny(start, end)) continue;
      add({ start, end, kind: rule.kind, shownChars: rule.shownChars, replaced: true });
    }
  }
  for (const m of text.matchAll(LONG_STRING)) {
    const start = m.index!;
    const end = start + m[0].length;
    if (overlapsAny(start, end) || !looksRandom(m[0])) continue;
    add({ start, end, kind: "long random string", shownChars: 0, replaced: false });
  }
  return found.sort((a, b) => a.start - b.start);
}

/**
 * "replace" swaps each known secret for `[redacted: <kind>]`; "flag" leaves the
 * text as it was. Long random strings are only ever flagged. The count to store on
 * the event is the number of findings with `replaced: true`. "prose" adds PROSE_RULES.
 */
export function scanSecrets(text: string, mode: SecretMode, reach: "code" | "prose" = "code"): { text: string; findings: SecretFinding[] } {
  const ranges = collectRanges(text, reach === "prose" ? [...RULES, ...PROSE_RULES] : RULES);
  const findings: SecretFinding[] = [];
  let out = "";
  let copiedUpTo = 0;
  for (const r of ranges) {
    const length = r.end - r.start;
    const replaced = r.replaced && mode === "replace";
    const mask = `${text.slice(r.start, r.start + r.shownChars)}… (${length} chars)`;
    findings.push({ kind: r.kind, mask, length, start: r.start, replaced });
    if (!replaced) continue;
    out += text.slice(copiedUpTo, r.start) + `[redacted: ${r.kind}]`;
    copiedUpTo = r.end;
  }
  out += text.slice(copiedUpTo);
  return { text: out, findings };
}
