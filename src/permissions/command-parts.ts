// Reading a command line the way a shell would, as plainly as desk can, for
// the rules that look at what a command runs (rules.ts).
import { nameOf, readPrograms } from "./programs.ts";
import { readCommand } from "./risk.ts";

// What a run_command rule is tried on (docs/security/audit.md, B-7): the
// line, each command in it, and each program in it as plainly named, in its
// own letter case and folded to lower case (nameOf), so a deny on `curl*` also
// catches `make && curl …`, `/usr/bin/curl …`, `CURL …` (curl on macOS's
// filesystem), `sudo -u bob curl …` and `bash -c "curl …"`, and a deny on
// `sudo*` catches `ſudo …`. Text desk can't read is also
// split plainly (plainCommands), since a shell runs the lines before one it
// can't parse. Where desk can't tell what a wrapper runs (an option it doesn't
// know, `script`, `watch`, find's -exec), every word after that point is tried
// as the program, so a deny still refuses `xargs --max-a 1 curl x` (FC-1), and
// each such word holding a space or an operator is split as a command string.
// More parts can only add asks and denies: a call is allowed only when every
// part is, so no allow rule grows broader.
//
// Each program in a command gets a copy of the words after it, so a line of
// 20,000 `sudo`s would build 20,000 near-full copies (B-11). Past
// MAX_PROGRAMS programs (or words that may be one) in one command only the
// first are expanded and `tooMuch` is set, so decideWithThread asks.
const MAX_PROGRAMS = 32;
export type Parts = { parts: string[]; tooMuch: boolean };

export function partsOf(command: string): Parts {
  const reading = readCommand(command);
  const parts = new Set([command]);
  let tooMuch = false;
  const addPlainly = (words: string[]) => {
    const line = words.join(" ");
    parts.add(line);
    // Where each word starts in `line`: the words after a program are then a
    // slice of it rather than a fresh join of a copied array.
    const starts: number[] = [];
    let offset = 0;
    for (const word of words) {
      starts.push(offset);
      offset += word.length + 1;
    }
    const { programs, unsureFrom } = readPrograms(words);
    const maybePrograms = unsureFrom === -1 ? [] : words.map((_, at) => at).slice(unsureFrom);
    const candidates = [...new Set([...programs, ...maybePrograms])];
    if (candidates.length > MAX_PROGRAMS) tooMuch = true;
    // A command string such a wrapper hands to sh -c, as watch, `script -c`,
    // `flock -c`, parallel and `su -c` do: `watch 'make; curl x'`.
    const strings: string[] = [];
    for (const at of candidates.slice(0, MAX_PROGRAMS)) {
      const word = words[at]!;
      const rest = at + 1 < words.length ? ` ${line.slice(starts[at + 1])}` : "";
      parts.add(word.slice(word.lastIndexOf("/") + 1) + rest);
      parts.add(nameOf(word) + rest);
      if (word.includes("$")) {
        const decoded = unquoted(word);
        parts.add(decoded.slice(decoded.lastIndexOf("/") + 1) + rest);
        parts.add(nameOf(decoded) + rest);
      }
      const isUnsure = unsureFrom !== -1 && at >= unsureFrom;
      if (isUnsure && /[\s;&|()<>`{}]/.test(word)) strings.push(word);
    }
    // plainCommands leaves no space or operator in a word, so this reads one level.
    for (const text of strings) {
      for (const inner of plainCommands(text)) addPlainly(inner);
    }
  };
  for (const segment of reading.segments) addPlainly(segment.words);
  for (const flag of reading.flags) {
    // A backslash before a newline joins two lines, unless it is quoted or in
    // a comment, which desk can't tell here, so both readings are tried.
    const joined = flag.segment.replace(/\\\n/g, "");
    for (const text of new Set([flag.segment, joined])) {
      for (const words of plainCommands(text)) addPlainly(words);
    }
  }
  return { parts: [...parts], tooMuch };
}

// The name the shell runs for `$'\x63url'`, `$"curl"` or `cur$'l'`, all curl.
// tokensOf keeps the `$` of ANSI-C and locale quoting, and the escapes inside
// it, so the `$` is dropped and \xHH, \NNN, \uHHHH and \UHHHHHHHH are
// decoded. Any other escape just loses its backslash, and a `$` that starts a
// variable is dropped too: a wrong name here only adds a part.
function unquoted(word: string): string {
  const escapes = /\\(?:x([0-9A-Fa-f]{1,2})|([0-7]{1,3})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|(.))/gs;
  return word.replaceAll("$", "").replace(escapes, (_, hex, octal, short, long, other) => {
    if (octal !== undefined) return String.fromCodePoint(parseInt(octal, 8));
    if (other !== undefined) return other;
    const code = parseInt(hex ?? short ?? long, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

// Text desk can't read, split as plainly as can be: at every newline,
// operator and brace, with quotes and backslashes dropped.
export function plainCommands(text: string): string[][] {
  // `2>&1`, `&>`, `>&` and `>|` are redirects, not the operators & and |.
  const plain = text.replace(/["'\\]/g, "").replace(/[<>]&|&>|>\|/g, ">");
  return plain.split(/[\n;&|(){}`]/).map(plainWords).filter((words) => words.length > 0);
}

// A piece's words without its redirects and their files: `2>/dev/null git
// clean`, `> log git clean` and `git>log clean` all run git.
function plainWords(piece: string): string[] {
  const words: string[] = [];
  const raw = piece.split(/\s+/);
  for (let at = 0; at < raw.length; at++) {
    const word = raw[at]!;
    const redirect = word.search(/[<>]/);
    if (redirect === -1) {
      if (word !== "") words.push(word);
      continue;
    }
    // Digits just before a redirect name a file descriptor: the 2 of `2>log`.
    const before = word.slice(0, redirect);
    if (!/^\d*$/.test(before)) words.push(before);
    // A redirect with nothing after it takes the next word as its file.
    if (/[<>]$/.test(word)) at++;
  }
  return words;
}
