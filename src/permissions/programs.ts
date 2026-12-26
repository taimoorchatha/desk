// Where a word of a command runs as a program. YOLO's risk check and the
// owner's command rules look for a program's name only there: `grep node`
// and `ls src/batch` name programs as arguments, which run nothing, while
// `sudo -u bob nice rm -rf ~` still runs rm (docs/spec/yolo.md, "Reading the
// command"). Pure text in, word positions out.

// `/bin/rm` runs rm. So do `RM` and `/BIN/Rm` on macOS's default filesystem,
// which ignores letter case, so every list of names is matched in lower case.
// It folds Unicode case, not just ASCII: `ſudo` runs sudo, `ßh` runs ssh and
// `ﬁnd` runs find. Upper case first turns ſ into S, ß into SS and ﬁ into FI.
export const nameOf = (word: string) => word.slice(word.lastIndexOf("/") + 1).toUpperCase().toLowerCase();

// `X=1 make` sets X for make, which is the program, and so do bash's `X+=1
// make` and the array element of bash, zsh and ksh in `a[1]=x make`.
export const isSetting = (word: string) => /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(word);

// Words the shell reads before a command: `then $R x` runs $R. The shell's own
// list is closed, unlike the list of wrappers below; the words of zsh and csh
// that run the next word (`noglob`, `repeat 3`) are listed there.
const RESERVED = ["if", "then", "else", "elif", "do", "while", "until", "!"];

// A program that runs the command after it. `values` are its options that
// take the next word as their value (`sudo -u bob`), `flags` the options that
// take none, `operands` counts the words before the command (timeout's
// duration), and `queries` are option letters that make it run nothing
// (`command -v rm` only says where rm is). `plusNumber` makes a `+5` word an
// option too, as csh's builtin nice takes it. An option in neither list is one
// desk can't read, so the owner's rules try every word after it as the
// program (docs/security/audit.md, FC-1).
type Wrapper = { values: string[]; flags: string[]; operands?: number; queries?: string; plusNumber?: boolean };

// The common wrappers, with their GNU, BSD and macOS options. A wrapper
// missing here and from UNREAD hides the program after it, a known miss the
// risk check's tests keep in view.
const WRAPPERS = new Map<string, Wrapper>([
  [
    "sudo",
    {
      values: ["-C", "-D", "-g", "-h", "-p", "-R", "-r", "-T", "-t", "-U", "-u"],
      flags: ["-A", "-B", "-b", "-E", "-e", "-H", "-i", "-K", "-k", "-l", "-N", "-n", "-P", "-S", "-s", "-V", "-v"],
    },
  ],
  ["doas", { values: ["-u", "-C", "-a"], flags: ["-L", "-n", "-s"] }],
  // -S's value is the command itself, split into words (envSplitLine), so
  // it is read as taking none: what follows it is the program.
  ["env", { values: ["-a", "-C", "-L", "-P", "-U", "-u"], flags: ["-", "-0", "-i", "-S", "-v"] }],
  [
    "xargs",
    {
      values: ["-a", "-d", "-E", "-I", "-J", "-L", "-n", "-P", "-R", "-S", "-s"],
      flags: ["-0", "-e", "-i", "-l", "-o", "-p", "-r", "-t", "-x"],
    },
  ],
  ["nice", { values: ["-n"], flags: [], plusNumber: true }],
  ["ionice", { values: ["-c", "-n", "-p", "-P", "-u"], flags: ["-t"] }],
  ["timeout", { values: ["-s", "-k"], flags: ["-f", "-p", "-v"], operands: 1 }],
  ["gtimeout", { values: ["-s", "-k"], flags: ["-f", "-p", "-v"], operands: 1 }],
  ["stdbuf", { values: ["-i", "-o", "-e"], flags: [] }],
  ["caffeinate", { values: ["-t", "-w"], flags: ["-d", "-i", "-m", "-s", "-u"] }],
  ["time", { values: ["-f", "-o"], flags: ["-a", "-h", "-l", "-p", "-q", "-v"] }],
  ["exec", { values: ["-a"], flags: ["-c", "-l"] }],
  ["command", { values: [], flags: ["-p", "-v", "-V"], queries: "vV" }],
  ["builtin", { values: [], flags: [] }],
  ["nohup", { values: [], flags: [] }],
  ["setsid", { values: [], flags: ["-c", "-f", "-w"] }],
  // zsh's precommand modifiers and coproc, and the repeat of zsh and csh.
  ["noglob", { values: [], flags: [] }],
  ["nocorrect", { values: [], flags: [] }],
  ["coproc", { values: [], flags: [] }],
  ["repeat", { values: [], flags: [], operands: 1 }],
]);

// Long options, which GNU tools take as `--name value` or `--name=value`. One
// list for all wrappers: a long option is the same kind of word wherever it
// is met, and one a wrapper lacks only reads a word wrongly where it would
// fail anyway.
const LONG_VALUES = [
  // sudo
  "--chdir", "--chroot", "--close-from", "--command-timeout", "--group", "--host", "--other-user", "--prompt", "--role", "--type", "--user",
  // env
  "--argv0", "--unset",
  // xargs
  "--arg-file", "--delimiter", "--max-args", "--max-chars", "--max-procs", "--process-slot-var",
  // nice, ionice, timeout, stdbuf, time
  "--adjustment", "--class", "--classdata", "--pid", "--pgid", "--uid", "--signal", "--kill-after", "--input", "--output", "--error", "--format",
];
const LONG_FLAGS = [
  // sudo
  "--askpass", "--background", "--bell", "--edit", "--login", "--list", "--non-interactive", "--preserve-env", "--preserve-groups",
  "--remove-timestamp", "--reset-timestamp", "--set-home", "--shell", "--stdin", "--validate",
  // env: the signal options take a value only after `=`, and -S's is the command
  "--ignore-environment", "--null", "--debug", "--block-signal", "--default-signal", "--ignore-signal", "--list-signal-handling", "--split-string",
  // xargs: --eof, --replace and --max-lines take a value only after `=`
  "--eof", "--replace", "--max-lines", "--exit", "--interactive", "--no-run-if-empty", "--open-tty", "--show-limits", "--verbose",
  // ionice, timeout, time, setsid
  "--ignore", "--foreground", "--preserve-status", "--append", "--portability", "--quiet", "--ctty", "--fork", "--wait",
];

// Programs that run a command among their arguments, whose options desk
// doesn't read: every word after one may be the program. Not programs
// named by a subcommand (`uv run`, `bundle exec`), where a word after the
// name is often an argument and a deny would refuse what it doesn't name.
const UNREAD = [
  "arch", "busybox", "catchsegv", "chroot", "chronic", "chrt", "cpulimit", "dbus-run-session", "eatmydata", "entr", "faketime", "fakeroot",
  "firejail", "flock", "hyperfine", "ltrace", "nocache", "nsenter", "numactl", "parallel", "pkexec", "prlimit", "proxychains", "proxychains4",
  "rlwrap", "runuser", "sandbox-exec", "script", "sem", "setpriv", "sg", "ssh-agent", "strace", "su", "systemd-run", "taskpolicy", "taskset",
  "torsocks", "trickle", "unbuffer", "unshare", "valgrind", "watch", "xvfb-run",
];

// find runs the command after any of these, up to its `;` or `+`.
const FIND_RUNS = ["-exec", "-execdir", "-ok", "-okdir"];

// How a wrapper reads an option: "next" when it takes the next word as its
// value (`-u bob`, `-Eu bob`, `--user bob`), "none" when it takes none (`-E`,
// `-ubob`, `--user=bob`), and "unknown" when desk doesn't know the option. In
// a bundle, the first letter that takes a value takes the rest of the bundle,
// or the next word if none is left.
function optionKind(option: string, wrapper: Wrapper): "next" | "none" | "unknown" {
  if (option.startsWith("--")) {
    const name = option.split("=")[0]!;
    const isKnown = LONG_VALUES.includes(name) || LONG_FLAGS.includes(name);
    if (!isKnown) return "unknown";
    const hasValue = name !== option;
    return LONG_VALUES.includes(name) && !hasValue ? "next" : "none";
  }
  for (let at = 1; at < option.length; at++) {
    const letter = `-${option[at]}`;
    if (wrapper.values.includes(letter)) return at === option.length - 1 ? "next" : "none";
    if (!wrapper.flags.includes(letter)) return "unknown";
  }
  return "none";
}

// Where a wrapper's command starts, reading from `from`: `at` is the index of
// the word it runs, or -1 if none, read as if an option desk doesn't know took
// no value. `unsureFrom` is the index of the word after the first such option,
// or -1 when every option was known.
function wrappedAt(words: string[], from: number, wrapper: Wrapper): { at: number; unsureFrom: number } {
  let operands = wrapper.operands ?? 0;
  let optionsEnded = false;
  let unsureFrom = -1;
  for (let at = from; at < words.length; at++) {
    const word = words[at]!;
    // A lone `-` too: env reads it as -i.
    const isOption = !optionsEnded && word.startsWith("-");
    const isPlusNumber = !optionsEnded && wrapper.plusNumber === true && /^\+\d+$/.test(word);
    if (isPlusNumber) continue;
    if (isOption && word === "--") {
      optionsEnded = true;
      continue;
    }
    const isQuery = isOption && /^-[A-Za-z]+$/.test(word) && [...(wrapper.queries ?? "")].some((letter) => word.includes(letter));
    if (isQuery) return { at: -1, unsureFrom };
    if (isOption) {
      const kind = optionKind(word, wrapper);
      if (kind === "unknown" && unsureFrom === -1) unsureFrom = at + 1;
      if (kind === "next") at++;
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
    return { at, unsureFrom };
  }
  return { at: -1, unsureFrom };
}

// The positions of a segment's words that run as programs: its command word,
// after any `VAR=value` words and the shell's own words, then the program each
// wrapper in front of it runs. Empty for a segment of settings or redirects.
export function programsOf(words: string[]): number[] {
  return readPrograms(words).programs;
}

// programsOf's reading, and where desk stops being sure of it: `unsureFrom`
// is the index of the first word that may run as a program though desk can't
// tell, behind a wrapper option it doesn't know, a program in UNREAD, find's
// -exec or a program name built at run time, and -1 when it can tell. Every
// word from there on may be the program.
export function readPrograms(words: string[]): { programs: number[]; unsureFrom: number } {
  const programs: number[] = [];
  let unsureFrom = -1;
  let at = words.findIndex((word) => !isSetting(word) && !RESERVED.includes(word));
  while (at !== -1) {
    programs.push(at);
    const name = nameOf(words[at]!);
    const isFirstDoubt = unsureFrom === -1;
    if (UNREAD.includes(name) && isFirstDoubt) unsureFrom = at + 1;
    if (name === "find" && isFirstDoubt) unsureFrom = findRunsAt(words, at + 1);
    // An expansion that turns out empty vanishes, so `$E curl x` runs curl.
    const isBuilt = /[$`]/.test(words[at]!);
    if (isBuilt && isFirstDoubt) unsureFrom = at + 1;
    const wrapper = WRAPPERS.get(name);
    if (wrapper === undefined) break;
    const wrapped = wrappedAt(words, at + 1, wrapper);
    if (unsureFrom === -1) unsureFrom = wrapped.unsureFrom;
    // `time ! curl x` runs curl: the time of bash and zsh takes a pipeline,
    // which may start with `!`.
    let next = wrapped.at;
    while (name === "time" && words[next] === "!") next++;
    at = next < words.length ? next : -1;
  }
  return { programs, unsureFrom };
}

// The index of the word after find's first -exec (or its kin), or -1.
function findRunsAt(words: string[], from: number): number {
  const at = words.findIndex((word, index) => index >= from && FIND_RUNS.includes(word));
  return at === -1 ? -1 : at + 1;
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
