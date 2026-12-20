// How rules.ts compares a permission rule's tool and match globs with a call.

// A `*` matches any run of characters, slashes included. `\*` matches a
// star and `\\` a backslash, so a rule can name a resource exactly (see
// alwaysRule). Everything else is literal. A star is null in the list.
function globPieces(glob: string): (string | null)[] {
  const pieces: (string | null)[] = [];
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    const next = glob[i + 1];
    const isEscape = char === "\\" && (next === "*" || next === "\\");
    if (isEscape) {
      pieces.push(next);
      i++;
      continue;
    }
    pieces.push(char === "*" ? null : char);
  }
  return pieces;
}

// Letter case as a regex's "i" flag folds it, so no match result changed
// when the regex went away. Always one code unit out for one in, so a folded
// text keeps its positions.
function foldCase(char: string): string {
  const code = char.charCodeAt(0);
  if (code < 128) return code >= 97 && code <= 122 ? String.fromCharCode(code - 32) : char;
  const upper = char.toUpperCase();
  const changesLength = upper.length !== 1;
  const leavesAscii = upper.charCodeAt(0) < 128;
  return changesLength || leavesAscii ? char : upper;
}

function foldText(text: string): string {
  // Plain ASCII, nearly every command, folds in one native call.
  if (/^[\x00-\x7f]*$/.test(text)) return text.toUpperCase();
  const folded: string[] = new Array(text.length);
  for (let at = 0; at < text.length; at++) folded[at] = foldCase(text[at]!);
  return folded.join("");
}

// The literal text between the stars: "a*b*c" is ["a", "b", "c"].
function globRuns(glob: string): string[] {
  const runs = [""];
  for (const piece of globPieces(glob)) {
    if (piece === null) runs.push("");
    else runs[runs.length - 1] += piece;
  }
  return runs;
}

// The first run must open the text, the last must close it, and the runs
// between must appear in order, each at its first place after the one before.
// Taking each first is enough, since an earlier match only leaves more text
// for the runs after it. Built-in string search does the work, so a long
// command takes the time of a few searches, never a regex's backtracking.
export function globMatches(glob: string, text: string, ignoreCase: boolean): boolean {
  const runs = globRuns(ignoreCase ? foldText(glob) : glob);
  const line = ignoreCase ? foldText(text) : text;
  if (runs.length === 1) return line === runs[0];
  const first = runs[0]!;
  const last = runs[runs.length - 1]!;
  const lastStart = line.length - last.length;
  if (lastStart < first.length) return false;
  if (!line.startsWith(first) || !line.endsWith(last)) return false;
  let from = first.length;
  for (const run of runs.slice(1, -1)) {
    const at = line.indexOf(run, from);
    if (at === -1 || at + run.length > lastStart) return false;
    from = at + run.length;
  }
  return true;
}
