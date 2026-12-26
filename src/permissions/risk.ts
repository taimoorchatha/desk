// YOLO's risk check (docs/spec/yolo.md, "The risk check"): the parts of a
// command line that still ask the owner under YOLO. It reads the line the way
// a shell splits it, far enough to see every command it holds, then tries each
// rule on every segment. Pure text in, flags out: nothing here runs, expands
// or touches the disk. It is a speed bump for the obvious case, never a
// boundary: the sandbox is the boundary, so a wrong guess may only add an ask.
import { envSplitLine, nameOf, programsOf } from "./programs.ts";
import { type Unrecorded, unrecordedFlags } from "./risk-files.ts";
import { NETWORK_RULES } from "./risk-network.ts";

// One part of a command that should ask, and the reason the owner is shown.
export type Flag = { segment: string; rule: string; reason: string };

// A redirect of a segment: `2>/dev/null` is { operator: ">", target: "/dev/null" }.
export type Redirect = { operator: string; target: string };

// One command of a line: its words, its redirects, and whether a pipe feeds
// its input, directly or through the ( … ) or { … } group it is in.
export type Segment = { words: string[]; redirects: Redirect[]; piped: boolean };

// Every segment of a command, nested ones included, and what couldn't be read.
export type Reading = { segments: Segment[]; flags: Flag[] };

type Token = { text: string; isOperator: boolean };
type Read = { tokens: Token[]; bodies: string[]; hereBodies: string[] };
// A here-document waiting for its body. `<<-` lets tabs stand before the delimiter.
type Here = { delimiter: string; stripsTabs: boolean };

// Longest first, so `>>` isn't read as two `>`.
const OPERATORS = ["<<<", "&&", "||", "|&", "<<-", ">>", ">|", ">&", "&>", "<<", "<&", "<>", ";", "|", "&", "(", ")", "<", ">", "\n"];
const REDIRECTS = ["<", "<<", "<<-", "<<<", "<&", "<>", ">", ">>", ">|", ">&", "&>"];
const SHELLS = ["sh", "bash", "zsh", "dash", "ash", "ksh", "mksh", "yash", "posh", "fish", "csh", "tcsh"];
const RUNTIMES = ["python", "python3", "node", "bun", "deno", "perl", "ruby"];
const INTERPRETERS = [...SHELLS, ...RUNTIMES];
// The quote state inside a $'…' word.
const ANSI = "$'";
// The quote state all through a here-document's body, which no quote ends.
const HERE = "here";

// A body inside a body inside a body is read; one more level asks instead.
const MAX_DEPTH = 3;

// The model writes the command, so its length is capped. The check is linear,
// and at this size the worst input takes about 15 ms on a busy machine.
const MAX_LENGTH = 10_000;

// The index of the `)` that closes the `(` at `open`, or -1. A quoted or
// escaped paren doesn't count, and a `$(…)` inside is stepped over whole.
// Backticks and comments aren't followed: a paren inside one moves where the
// body ends, and the text on both sides of that point is still read.
function closingParen(line: string, open: number): number {
  let depth = 0;
  let quote = "";
  for (let i = open; i < line.length; i++) {
    const char = line[i]!;
    if (quote === "'") {
      if (char === "'") quote = "";
      continue;
    }
    if (char === "\\") {
      i++;
      continue;
    }
    if (char === "$" && line[i + 1] === "(") {
      const inner = closingParen(line, i + 1);
      if (inner === -1) return -1;
      i = inner;
      continue;
    }
    if (char === '"') quote = quote === "" ? '"' : "";
    if (quote !== "") continue;
    if (char === "'") quote = "'";
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (depth === 0) return i;
  }
  return -1;
}

// The index of the backtick that closes the one at `open`, or -1.
function closingTick(line: string, open: number): number {
  for (let i = open + 1; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "`") return i;
  }
  return -1;
}

// A here-document's body: the lines from `from` up to the one that is its
// delimiter, and where the line after that one starts. Undefined when the line
// before the delimiter ends in a backslash: whether the shell joins the two
// depends on how the delimiter was quoted, which its word no longer shows.
function hereBody(line: string, from: number, here: Here): { body: string; next: number } | undefined {
  let start = from;
  while (start < line.length) {
    const newline = line.indexOf("\n", start);
    const end = newline === -1 ? line.length : newline;
    const row = line.slice(start, end);
    const bare = here.stripsTabs ? row.replace(/^\t+/, "") : row;
    const isDelimiter = bare === here.delimiter;
    const isJoined = start > from && line[start - 2] === "\\";
    if (isDelimiter && isJoined) return undefined;
    if (isDelimiter) return { body: line.slice(from, start), next: end + 1 };
    start = end + 1;
  }
  return { body: line.slice(from), next: line.length };
}

// Words and operators, with quotes and backslashes honoured and nothing
// expanded. The bodies of $(…), `…`, <(…) and >(…) are returned to be read as
// commands themselves; each also stays in its word as written, so the word
// still holds its `$` or backtick. Here-document bodies are returned apart, so
// a quote in one can't change how the line after it is read. Undefined when a
// quote or body never closes. With `isHere` the text is a here-document's
// body: one word, in which only a backslash, $(…) and backticks mean anything.
function tokensOf(line: string, isHere: boolean): Read | undefined {
  const tokens: Token[] = [];
  const bodies: string[] = [];
  const hereBodies: string[] = [];
  // The here-documents opened on the current line; their bodies follow it.
  let opened: Here[] = [];
  // Undefined between words; "" is a real word, as `''` is.
  let word: string | undefined;
  let quote = isHere ? HERE : "";
  const add = (text: string) => {
    word = (word ?? "") + text;
  };
  const endWord = () => {
    if (word === undefined) return;
    const before = tokens.at(-1);
    const opensHere = before?.isOperator === true && before.text.startsWith("<<") && before.text !== "<<<";
    if (opensHere) opened.push({ delimiter: word, stripsTabs: before.text === "<<-" });
    tokens.push({ text: word, isOperator: false });
    word = undefined;
  };
  let i = 0;
  while (i < line.length) {
    const char = line[i]!;
    const next = line[i + 1] ?? "";
    if (quote === ANSI && char === "\\") {
      // bash reads \' inside $'…' as a quote character and dash reads it as the
      // closing quote, so no one reading is right for both.
      if (next === "'") return undefined;
      add(char + next);
      i += 2;
      continue;
    }
    if (quote === "'" || quote === ANSI) {
      if (char === "'") quote = "";
      else add(char);
      i++;
      continue;
    }
    if (char === "\\") {
      // Before a newline it joins two lines; before anything else it makes that character plain.
      if (next !== "\n") add(next);
      i += 2;
      continue;
    }
    const opensProcess = quote === "" && (char === "<" || char === ">") && next === "(";
    const opensBody = (char === "$" && next === "(") || opensProcess;
    const isTick = char === "`";
    if (opensBody || isTick) {
      const end = isTick ? closingTick(line, i) : closingParen(line, i + 1);
      if (end === -1) return undefined;
      // The shell takes one backslash off \\, \` and \$ before it reads a backtick body.
      const body = isTick ? line.slice(i + 1, end).replace(/\\([\\`$])/g, "$1") : line.slice(i + 2, end);
      bodies.push(body);
      add(line.slice(i, end + 1));
      i = end + 1;
      continue;
    }
    if (quote === "" && char === "$" && next === "'") {
      add("$");
      quote = ANSI;
      i += 2;
      continue;
    }
    // Outside quotes, a # that starts a word comments out the rest of its line.
    if (quote === "" && char === "#" && word === undefined) {
      const end = line.indexOf("\n", i);
      i = end === -1 ? line.length : end;
      continue;
    }
    const isQuote = (char === '"' && quote !== HERE) || (char === "'" && quote === "");
    if (isQuote) {
      quote = quote === "" ? char : "";
      add("");
      i++;
      continue;
    }
    // A brace is an operator only standing alone, as in `f(){ …; }`: `{}`, `${X}` and `{a,b}` are words.
    const isBrace = (char === "{" || char === "}") && word === undefined && /^[\s;&|)]?$/.test(next);
    // Most characters start no operator, so the list is tried only at one that can.
    const mayOperate = "&|;()<>\n".includes(char);
    const operator = isBrace ? char : mayOperate ? OPERATORS.find((candidate) => line.startsWith(candidate, i)) : undefined;
    if (quote === "" && operator !== undefined) {
      // Digits glued to the front of a redirect name a file descriptor: the 2 of `2>&1` is no word.
      const isDescriptor = REDIRECTS.includes(operator) && /^\d+$/.test(word ?? "");
      if (isDescriptor) word = undefined;
      endWord();
      tokens.push({ text: operator, isOperator: true });
      i += operator.length;
      if (operator !== "\n") continue;
      for (const here of opened) {
        const found = hereBody(line, i, here);
        if (found === undefined) return undefined;
        hereBodies.push(found.body);
        i = found.next;
      }
      opened = [];
      continue;
    }
    const isSpace = char === " " || char === "\t" || char === "\r";
    if (quote === "" && isSpace) endWord();
    else add(char);
    i++;
  }
  if (quote !== "" && quote !== HERE) return undefined;
  endWord();
  return { tokens, bodies, hereBodies };
}

// A redirect doesn't end a segment: the word after it is its target, and the
// words on both sides belong to one command, as in `rm 2>/dev/null -rf ~`.
function segmentsOf(tokens: Token[]): Segment[] {
  const segments: Segment[] = [{ words: [], redirects: [], piped: false }];
  // Whether a pipe feeds each open ( or { group, the innermost last.
  const groups: boolean[] = [];
  let awaitsTarget = false;
  for (const token of tokens) {
    const current = segments.at(-1)!;
    if (!token.isOperator) {
      if (awaitsTarget) current.redirects.at(-1)!.target = token.text;
      else current.words.push(token.text);
      awaitsTarget = false;
      continue;
    }
    awaitsTarget = REDIRECTS.includes(token.text);
    if (awaitsTarget) {
      current.redirects.push({ operator: token.text, target: "" });
      continue;
    }
    const isEmpty = current.words.length + current.redirects.length === 0;
    const opensAfterPipe = isEmpty && current.piped;
    const isOpen = token.text === "(" || token.text === "{";
    const isClose = token.text === ")" || token.text === "}";
    if (isOpen) groups.push(opensAfterPipe || groups.at(-1) === true);
    if (isClose) groups.pop();
    const isPipe = token.text === "|" || token.text === "|&";
    segments.push({ words: [], redirects: [], piped: isPipe || groups.at(-1) === true });
  }
  return segments.filter((segment) => segment.words.length + segment.redirects.length > 0);
}

// The code a runtime is handed on its command line: the word after -c, -e or
// --eval, or after a bundle that ends in one, as in `perl -pe`.
function inlineCode(args: string[]): string | undefined {
  const at = args.findIndex((arg) => /^-[A-Za-z]*[ce]$/.test(arg) || arg === "--eval");
  return at === -1 ? undefined : args[at + 1];
}

// The words after the first of a segment's programs (programsOf) named one of
// `names`, or undefined when none is. Only a word that runs counts: `grep
// node` and `echo rm -rf ~` run grep and echo, not node or rm.
function argsAfter(words: string[], programs: number[], names: string[]): string[] | undefined {
  const at = programs.find((index) => names.includes(nameOf(words[index]!)));
  return at === undefined ? undefined : words.slice(at + 1);
}

// How a shell is started: its one-letter options, and its first operand, which
// is its code after -c and a script otherwise.
type Start = { options: string; operand: string | undefined };

// Reads the words from `from` on as a shell's arguments. The options come
// first, in any order and bundled any way: `-e -c`, `-cx`, `-c --`, `-c -e`.
function shellStart(words: string[], from: number): Start {
  let options = "";
  for (let at = from; at < words.length; at++) {
    const word = words[at]!;
    if (word === "--") return { options, operand: words[at + 1] };
    const isOption = /^[-+]./.test(word);
    if (!isOption) return { options, operand: word };
    if (/^-[A-Za-z]+$/.test(word)) options += word;
    // -o and -O take a name: the script of `bash -o pipefail x.sh` is x.sh,
    // and bash's --rcfile and --init-file a file. An interpreter's name is
    // left to be the operand instead, so that no walk passes the next
    // interpreter word and a segment is read only once.
    const isName = !INTERPRETERS.includes(nameOf(words[at + 1] ?? ""));
    const takesName = /^[-+][A-Za-z]*[oO]$/.test(word);
    const takesFile = word === "--rcfile" || word === "--init-file";
    if ((takesName || takesFile) && isName) at++;
  }
  return { options, operand: undefined };
}

// The code each shell at one of `positions` is handed after -c.
function shellCode(words: string[], positions: number[]): string[] {
  const code: string[] = [];
  for (const at of positions) {
    if (!SHELLS.includes(nameOf(words[at]!))) continue;
    const start = shellStart(words, at + 1);
    if (start.options.includes("c") && start.operand !== undefined) code.push(start.operand);
  }
  return code;
}

// What a segment gives a shell to run: the code after a shell's -c, all of
// eval's arguments, trap's action, the line env's -S splits, and a here-string
// (`bash <<< 'rm -rf ~'`). The code after -c and a here-string are read
// wherever a shell is named, since programs desk doesn't follow run it too:
// `find . -exec sh -c '…' \;`. Reading more can only add asks.
function handedToShell(segment: Segment): string[] {
  const { words } = segment;
  const programs = programsOf(words);
  const handed = shellCode(words, words.map((_, at) => at));
  const evalArgs = argsAfter(words, programs, ["eval"]);
  if (evalArgs !== undefined) handed.push(evalArgs.join(" "));
  const split = envSplitLine(argsAfter(words, programs, ["env"]) ?? []);
  if (split !== undefined) handed.push(split);
  const trapAction = argsAfter(words, programs, ["trap"])?.find((arg) => arg !== "--");
  if (trapAction !== undefined) handed.push(trapAction);
  const hereStrings = segment.redirects.filter((redirect) => redirect.operator === "<<<").map((redirect) => redirect.target);
  if (words.some((word) => SHELLS.includes(nameOf(word)))) handed.push(...hereStrings);
  return handed;
}

function readInto(reading: Reading, text: string, depth: number, isHere = false): void {
  if (depth > MAX_DEPTH) {
    reading.flags.push({ segment: text, rule: "nested", reason: "nested too deep to check" });
    return;
  }
  const line = tokensOf(text, isHere);
  if (line === undefined) {
    reading.flags.push({ segment: text, rule: "unreadable", reason: "desk can't read this command" });
    return;
  }
  // A here-document's text is no command itself; only the bodies inside it run.
  const segments = isHere ? [] : segmentsOf(line.tokens);
  const nested = [...line.bodies];
  for (const segment of segments) {
    reading.segments.push(segment);
    nested.push(...handedToShell(segment));
  }
  for (const body of nested) readInto(reading, body, depth + 1);
  // A here-document's body is read twice. As commands, in case the `<<` was
  // something else (`((1<<2))` is arithmetic in bash). And as the text the
  // shell expands, where quotes mean nothing: '$(rm -rf ~)' still runs.
  for (const body of line.hereBodies) {
    readInto(reading, body, depth + 1);
    readInto(reading, body, depth + 1, true);
  }
}

export function readCommand(command: string): Reading {
  const reading: Reading = { segments: [], flags: [] };
  if (command.length > MAX_LENGTH) {
    reading.flags.push({ segment: command, rule: "too-long", reason: "too long for desk to check" });
    return reading;
  }
  readInto(reading, command, 0);
  return reading;
}

// The local rules: what rewind can't undo, and code desk can't read. `why`
// gets the words after the program and gives the reason, or nothing.
export type Rule = { id: string; programs: string[]; why: (args: string[]) => string | undefined };

// Never flagged, so a chat can always stop its own runaway process. The
// sandbox lets a command signal only processes inside its own sandbox.
const STOPS = ["kill", "pkill", "killall"];

// Text the shell fills in while the command runs.
const isBuilt = (text: string) => /[$`]/.test(text);
// One-letter flags come bundled (`-rf`), so a letter is looked for in all of them at once.
const shortFlags = (args: string[]) => args.filter((arg) => /^-[A-Za-z]/.test(arg)).join("");
const isStdin = (path: string) => path === "-" || path === "/dev/stdin" || path.startsWith("/dev/fd/") || path.startsWith("<(");

function wideDelete(args: string[]): string | undefined {
  const isDeepOrForced = /[rRf]/.test(shortFlags(args)) || args.includes("--recursive") || args.includes("--force");
  const operands = args.filter((arg) => !arg.startsWith("-"));
  const loose = operands.find((path) => {
    const leavesFolder = /^[/~]/.test(path) || path.includes("..");
    const isWholeFolder = /^(\.\/*)+$/.test(path);
    const isPattern = /[*?[{]/.test(path);
    return leavesFolder || isWholeFolder || isPattern;
  });
  // An argument the shell fills in may be a flag as well as a path: `F=-rf; rm $F x`.
  const unseen = args.find(isBuilt) ?? (isDeepOrForced ? loose : undefined);
  if (unseen !== undefined) return `deletes \`${unseen}\`, a path desk can't pin down; checkpoints don't keep nested repos, .git, .env files or folders desk skips such as node_modules, build or dist`;
  // With no operand its paths come from elsewhere: `find . | xargs rm -f`.
  const isHanded = isDeepOrForced && operands.length === 0;
  return isHanded ? "deletes paths another command hands it; checkpoints don't keep nested repos, .git, .env files or folders desk skips such as node_modules, build or dist" : undefined;
}

function findDeletes(args: string[]): boolean {
  const runsProgram = args.includes("-exec") || args.includes("-execdir");
  const namesDelete = args.some((arg) => ["rm", "shred"].includes(nameOf(arg)));
  return args.includes("-delete") || (runsProgram && namesDelete);
}

const cleansIgnored = (args: string[]) => args.includes("clean") && /[xX]/.test(shortFlags(args));
// `git -c alias.p=push p` runs push under a name the rules can't follow, as
// do `--config-env` and a later `git p` after `git config alias.p push`.
const definesAlias = (args: string[]) => args.some((arg) => /^(--config-env=)?alias\./i.test(arg));

function dropsHistory(args: string[]): boolean {
  const has = (...words: string[]) => words.every((word) => args.includes(word));
  const prunes = has("gc") && args.some((arg) => arg.startsWith("--prune"));
  const dropsStash = has("stash", "drop") || has("stash", "clear");
  const forcesBranchDelete = has("branch", "-D") || has("branch", "--delete", "--force");
  const rewrites = has("filter-branch") || has("filter-repo");
  return has("reflog", "expire") || prunes || dropsStash || forcesBranchDelete || has("update-ref", "-d") || rewrites;
}

// The first word from `from` on that isn't an option: the script a runtime runs.
function scriptAt(words: string[], from: number): string | undefined {
  for (let at = from; at < words.length; at++) {
    if (words[at] === "-" || !words[at]!.startsWith("-")) return words[at];
  }
  return undefined;
}

// L5. With no script to run, or with -s, an interpreter runs what a pipe or a
// redirect feeds it. Each of the segment's programs is tried: in `cat x.sh |
// env -u node sh`, node is env's option value and sh reads the pipe.
function readsPipedCode(segment: Segment, programs: number[]): boolean {
  const { words } = segment;
  const isFed = segment.piped || segment.redirects.some((redirect) => redirect.operator.startsWith("<"));
  for (const at of programs) {
    const name = nameOf(words[at]!);
    if (!INTERPRETERS.includes(name)) continue;
    const start = SHELLS.includes(name) ? shellStart(words, at + 1) : { options: "", operand: scriptAt(words, at + 1) };
    const wasGivenCode = start.options.includes("c");
    const readsInput = start.options.includes("s") || start.operand === undefined;
    const runsInput = readsInput ? isFed : isStdin(start.operand ?? "");
    if (runsInput && !wasGivenCode) return true;
  }
  return false;
}

const RULES: Rule[] = [
  { id: "L1", programs: ["rm"], why: wideDelete },
  { id: "L2", programs: ["find"], why: (args) => (findDeletes(args) ? "deletes every file find matches" : undefined) },
  { id: "L3", programs: ["git"], why: (args) => (cleansIgnored(args) ? "deletes ignored files, among them .env files and folders desk skips (node_modules, build, dist), which checkpoints don't keep" : undefined) },
  { id: "L4", programs: ["git"], why: (args) => (dropsHistory(args) ? "removes git history; desk never snapshots the folder's own .git" : undefined) },
  { id: "L5", programs: ["source", "."], why: (args) => (isStdin(args[0] ?? "") ? "runs code it reads from a pipe" : undefined) },
  { id: "L6", programs: ["eval"], why: (args) => (args.some(isBuilt) ? "runs text built while it runs" : undefined) },
  { id: "L6", programs: RUNTIMES, why: (args) => (isBuilt(inlineCode(args) ?? "") ? "runs text built while it runs" : undefined) },
  { id: "L8", programs: ["alias"], why: () => "defines a command name desk can't follow" },
  { id: "L8", programs: ["git"], why: (args) => (definesAlias(args) ? "defines a command name desk can't follow" : undefined) },
  {
    id: "L9",
    programs: ["setsid", "disown", "daemonize", "screen", "tmux", "launchctl", "crontab", "at", "batch"],
    why: () => "starts something meant to keep running after this command; turning YOLO off won't stop it",
  },
];

// A glob or a brace builds a name too: `/bin/r[m]`, `{rm,-rf,x}`. `[` and `[[` are the test commands.
const isBuiltName = (word: string) => isBuilt(word) || (/[*?[{]/.test(word) && word !== "[" && word !== "[[");

function flagsOf(segment: Segment, rules: Rule[]): Flag[] {
  const { words } = segment;
  // Only where a word runs as a program, so `nice caffeinate /bin/rm -rf ~` is
  // checked as `rm -rf ~` and `echo rm -rf ~` as an echo. Each rule looks once,
  // at the first program it names, which keeps the check linear.
  const programs = programsOf(words);
  const program = programs.length > 0 ? words[programs.at(-1)!]! : "";
  if (STOPS.includes(nameOf(program))) return [];
  const flags: Flag[] = [];
  const add = (rule: string, reason: string) => flags.push({ segment: words.join(" "), rule, reason });
  // After the shell's own words or a wrapper too: `then $R x`, `sudo $R x`.
  if (programs.some((at) => isBuiltName(words[at]!))) add("built-name", "runs a command whose name is built while it runs");
  for (const rule of rules) {
    const args = argsAfter(words, programs, rule.programs);
    const reason = args === undefined ? undefined : rule.why(args);
    if (reason !== undefined) add(rule.id, reason);
  }
  if (readsPipedCode(segment, programs)) add("L5", "runs code it reads from a pipe");
  if (shellCode(words, programs).some(isBuilt)) add("L6", "runs text built while it runs");
  return flags;
}

// The parts of a command that still ask under YOLO. It asks; it never refuses.
// L7 runs only when the step listed what checkpoints don't keep.
export function riskOf(command: string, network = false, unrecorded?: Unrecorded): Flag[] {
  const reading = readCommand(command);
  const flags = [...reading.flags];
  const rules = network ? [...RULES, ...NETWORK_RULES] : RULES;
  for (const segment of reading.segments) flags.push(...flagsOf(segment, rules));
  if (unrecorded !== undefined) flags.push(...unrecordedFlags(reading.segments, unrecorded));
  // A here-document's body is read twice, so a flag inside one comes up twice.
  const seen = new Set<string>();
  return flags.filter((flag) => {
    const key = `${flag.rule} ${flag.segment}`;
    const isNew = !seen.has(key);
    seen.add(key);
    return isNew;
  });
}
