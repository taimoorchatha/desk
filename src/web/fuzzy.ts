// Fuzzy matching for the model picker: every word typed must match the model's
// name, id or provider, and the closer the match, the higher the score.
// Words match in tiers, best first; the scores are spaced out so a tier always
// beats the one below it.
const EXACT_WORD = 60;
const WORD_PREFIX = 50;
const SUBSTRING = 40;
const INITIALS = 30;
const SUBSEQUENCE = 20;
const TYPO = 10;
const TYPO_MIN_LENGTH = 4;
// Every model in a group shares its provider, so a provider match must not
// outrank a model whose own name or id matches the word.
const WEAK_TEXT_PENALTY = 15;

const SEPARATORS = /[\s.\-_/:()]+/g;

function wordsOf(text: string): string[] {
  return text.toLowerCase().split(SEPARATORS).filter(Boolean);
}

function isSubsequence(small: string, big: string): boolean {
  let at = 0;
  for (const letter of big) {
    if (letter === small[at]) at++;
  }
  return at === small.length;
}

// One substitution, insertion, deletion or swap of neighbours turns a into b.
function isOneEditAway(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  const restA = a.slice(same);
  const restB = b.slice(same);
  const isSubstitution = restA.slice(1) === restB.slice(1);
  const isExtraInA = restA.slice(1) === restB;
  const isExtraInB = restA === restB.slice(1);
  const isSwap = restA[0] === restB[1] && restA[1] === restB[0] && restA.slice(2) === restB.slice(2);
  return isSubstitution || isExtraInA || isExtraInB || isSwap;
}

// A typo may land in the middle of a word or in a prefix the owner stopped typing.
function isTypoOfWord(typed: string, word: string): boolean {
  const lengths = [typed.length - 1, typed.length, typed.length + 1];
  return lengths.some((length) => isOneEditAway(typed, word.slice(0, length)));
}

// How well one typed word matches one text, or 0 for no match. Of two texts in
// the same tier the shorter one is the tighter match, so it scores a hair higher.
function wordScore(typed: string, text: string): number {
  const words = wordsOf(text);
  // "op55" is looked for in "opus55", so spaces, dots and dashes never matter.
  const squashed = words.join("");
  const squashedTyped = typed.replace(SEPARATORS, "");
  const shorterIsBetter = (tier: number) => tier - squashed.length / 100;

  if (words.includes(typed)) return shorterIsBetter(EXACT_WORD);
  if (words.some((word) => word.startsWith(typed))) return shorterIsBetter(WORD_PREFIX);
  if (squashed.includes(squashedTyped)) return shorterIsBetter(SUBSTRING);

  const initials = words.map((word) => word[0]).join("");
  const isInitials = squashedTyped.length >= 2 && initials.includes(squashedTyped);
  if (isInitials) return shorterIsBetter(INITIALS);
  if (isSubsequence(squashedTyped, squashed)) return shorterIsBetter(SUBSEQUENCE);

  const canHaveTypo = typed.length >= TYPO_MIN_LENGTH;
  if (canHaveTypo && words.some((word) => isTypoOfWord(typed, word))) return shorterIsBetter(TYPO);
  return 0;
}

// null when a typed word matches none of the texts; otherwise the sum of each
// word's best score, so a bigger number is a closer match. Nothing typed matches all.
// Weak texts (the provider) still match, but score lower than the same match in a strong text.
export function fuzzyScore(query: string, texts: string[], weakTexts: string[] = []): number | null {
  const typedWords = query.toLowerCase().split(/\s+/).filter(Boolean);
  let total = 0;
  for (const typed of typedWords) {
    const strongBest = Math.max(0, ...texts.map((text) => wordScore(typed, text)));
    const weakScores = weakTexts.map((text) => wordScore(typed, text));
    const weakBest = Math.max(0, ...weakScores.filter((score) => score > 0).map((score) => score - WEAK_TEXT_PENALTY));
    const best = Math.max(strongBest, weakBest);
    if (best === 0) return null;
    total += best;
  }
  return total;
}
