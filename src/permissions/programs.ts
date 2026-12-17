// Where a word of a command runs as a program. YOLO's risk check and the
// owner's command rules look for a program's name only there: `grep node`
// and `ls src/batch` name programs as arguments, which run nothing, while
// `sudo -u bob nice rm -rf ~` still runs rm (docs/spec/yolo.md, "Reading the
// command"). Pure text in, word positions out.

// `/bin/rm` runs rm. So do `RM` and `/BIN/Rm` on macOS's default filesystem,
// which ignores letter case, so every list of names is matched in lower case.
export const nameOf = (word: string) => word.slice(word.lastIndexOf("/") + 1).toLowerCase();

// `X=1 make` sets X for make, which is the program, and so does bash's `X+=1 make`.
export const isSetting = (word: string) => /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(word);

// Words the shell reads before a command: `then $R x` runs $R. The shell's own
// list is closed, unlike the list of wrappers below.
const RESERVED = ["if", "then", "else", "elif", "do", "while", "until", "!"];

// A program that runs the command after it. `values` are its options that
// take the next word as their value (`sudo -u bob`), `operands` counts the
// words before the command (timeout's duration), and `queries` are option
// letters that make it run nothing (`command -v rm` only says where rm is).
type Wrapper = { values: string[]; operands?: number; queries?: string };

// The common wrappers, not every one: one missing here hides the program
// after it, a known miss the risk check's tests keep in view.
const WRAPPERS = new Map<string, Wrapper>([
  ["sudo", { values: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-r", "-t", "-T", "-U", "--user", "--group"] }],
  ["doas", { values: ["-u", "-C", "-a"] }],
  // -S's value is the command itself, split into words (envSplitLine).
  ["env", { values: ["-u", "-C", "-P", "-L", "-U", "--unset", "--chdir"] }],
  ["xargs", { values: ["-a", "-d", "-E", "-I", "-J", "-L", "-n", "-P", "-R", "-S", "-s"] }],
  ["nice", { values: ["-n", "--adjustment"] }],
  ["ionice", { values: ["-c", "-n"] }],
  ["timeout", { values: ["-s", "-k", "--signal", "--kill-after"], operands: 1 }],
  ["gtimeout", { values: ["-s", "-k", "--signal", "--kill-after"], operands: 1 }],
  ["stdbuf", { values: ["-i", "-o", "-e"] }],
  ["caffeinate", { values: ["-t", "-w"] }],
  ["time", { values: ["-f", "-o"] }],
  ["exec", { values: ["-a"] }],
  ["command", { values: [], queries: "vV" }],
  ["builtin", { values: [] }],
  ["nohup", { values: [] }],
  ["setsid", { values: [] }],
]);

// True when an option takes the next word as its value: `-u bob`, `-Eu bob`,
// `--user bob`, but not `-ubob` or `--user=bob`. In a bundle, the first letter
// that takes a value takes the rest of the bundle, or the next word if none.
function takesNext(option: string, values: string[]): boolean {
  if (option.startsWith("--")) return values.includes(option);
  for (let at = 1; at < option.length; at++) {
    if (values.includes(`-${option[at]}`)) return at === option.length - 1;
  }
  return false;
}

// The index of the word a wrapper runs, reading from `from`, or -1 if none.
function wrappedAt(words: string[], from: number, wrapper: Wrapper): number {
  let operands = wrapper.operands ?? 0;
  let optionsEnded = false;
  for (let at = from; at < words.length; at++) {
    const word = words[at]!;
    // A lone `-` too: env reads it as -i.
    const isOption = !optionsEnded && word.startsWith("-");
    if (isOption && word === "--") {
      optionsEnded = true;
      continue;
    }
    const isQuery = isOption && /^-[A-Za-z]+$/.test(word) && [...(wrapper.queries ?? "")].some((letter) => word.includes(letter));
    if (isQuery) return -1;
    if (isOption) {
      if (takesNext(word, wrapper.values)) at++;
      continue;
    }
    // `env X=1 make` and `sudo X=1 make` set X for make. env takes any word
    // holding `=` as one, `a-b=1` and `1=1` too, even after `--`; behind a
    // wrapper that takes none, reading past such a word only adds asks.
    if (word.includes("=")) continue;
    if (operands > 0) {
      operands--;
      continue;
    }
    return at;
  }
  return -1;
}

// The positions of a segment's words that run as programs: its command word,
// after any `VAR=value` words and the shell's own words, then the program each
// wrapper in front of it runs. Empty for a segment of settings or redirects.
export function programsOf(words: string[]): number[] {
  const programs: number[] = [];
  let at = words.findIndex((word) => !isSetting(word) && !RESERVED.includes(word));
  while (at !== -1) {
    programs.push(at);
    const wrapper = WRAPPERS.get(nameOf(words[at]!));
    if (wrapper === undefined) break;
    at = wrappedAt(words, at + 1, wrapper);
  }
  return programs;
}

// The command env's -S hands it, as a line to read again: env splits the
// value into words, runs them with the words after it, and reads its own
// options among them, so `env -S 'rm -rf ~'` and `env -S '-i rm' -rf ~` run
// rm. Read as `env <value> <words after>`. An -S after the command is read so
// too, which can only add asks.
export function envSplitLine(args: string[]): string | undefined {
  for (let at = 0; at < args.length; at++) {
    const split = /^(?:-[A-Za-z]*?S|--split-string=?)(.*)$/s.exec(args[at]!);
    if (split === null) continue;
    return ["env", split[1]!, ...args.slice(at + 1)].join(" ");
  }
  return undefined;
}
