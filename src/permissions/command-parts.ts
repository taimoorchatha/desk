// Reading a command line the way a shell would, as plainly as desk can, for
// the rules that look at what a command runs (rules.ts).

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
