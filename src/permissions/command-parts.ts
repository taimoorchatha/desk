// Reading a command line the way a shell would, as plainly as desk can, for
// the rules that look at what a command runs (rules.ts).
import { nameOf, programsOf } from "./programs.ts";
import { readCommand } from "./risk.ts";

// What a run_command rule is tried on (docs/security/audit.md, B-7): the
// line, each command in it, and each program in it as plainly named, in its
// own letter case and in lower case, so a deny on `curl*` also catches
// `make && curl …`, `/usr/bin/curl …`, `CURL …` (curl on macOS's filesystem),
// `sudo -u bob curl …` and `bash -c "curl …"`. Text desk can't read is also
// split plainly (plainCommands), since a shell runs the lines before one it
// can't parse. More parts can only add asks and denies.
//
// Each program in a command gets a copy of the words after it, so a line of
// 20,000 `sudo`s would build 20,000 near-full copies (B-11). Past
// MAX_PROGRAMS programs in one command only the first are expanded and
// `tooMuch` is set, so decideWithThread asks.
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
    const programs = programsOf(words);
    if (programs.length > MAX_PROGRAMS) tooMuch = true;
    for (const at of programs.slice(0, MAX_PROGRAMS)) {
      const word = words[at]!;
      const rest = at + 1 < words.length ? ` ${line.slice(starts[at + 1])}` : "";
      parts.add(word.slice(word.lastIndexOf("/") + 1) + rest);
      parts.add(nameOf(word) + rest);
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
