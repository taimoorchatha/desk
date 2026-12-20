// The model picker's scorer: which typed words match a model, and how closely.
import { expect, test } from "bun:test";
import { fuzzyScore } from "../../src/web/fuzzy.ts";

const opus = ["Claude Opus 5.5", "claude-opus-5-5", "Anthropic"];
const score = (query: string, texts = opus) => fuzzyScore(query, texts);

test("nothing typed matches every model, and a word that matches nothing rejects it", () => {
  expect(score("")).toBe(0);
  expect(score("   ")).toBe(0);
  expect(score("zebra")).toBeNull();
  expect(score("opus zebra")).toBeNull();
});

test("case, spaces, dots, dashes and underscores never matter", () => {
  expect(score("OPUS")).not.toBeNull();
  expect(score("op55")).not.toBeNull();
  expect(score("opus55")).not.toBeNull();
  expect(score("opus-5.5")).not.toBeNull();
  expect(score("gpt5mini", ["GPT-5 mini", "gpt-5-mini", "OpenAI"])).not.toBeNull();
  expect(score("gpt_5_mini", ["GPT-5 mini", "gpt-5-mini", "OpenAI"])).not.toBeNull();
});

test("each word may match a different field", () => {
  expect(score("anthropic opus")).not.toBeNull();
  expect(score("anthropic gpt")).toBeNull();
});

test("a word of 4 or more letters tolerates one typo, shorter words do not", () => {
  expect(score("sonet", ["Claude Sonnet 5.5", "claude-sonnet-5-5", "Anthropic"])).not.toBeNull();
  expect(score("opsu")).not.toBeNull();
  expect(score("oups")).not.toBeNull();
  expect(score("opxx")).toBeNull();
  expect(score("claud")).not.toBeNull();
  expect(score("clude")).not.toBeNull();
  expect(score("cluade")).not.toBeNull();
  expect(score("ops", ["Haiku", "haiku", "Anthropic"])).toBeNull();
});

test("of two matches of the same kind, the shorter text scores higher", () => {
  expect(score("opus", ["Opus", "opus", "X"])!).toBeGreaterThan(score("opus", ["Max Opus Fan", "max-opus-fan", "X"])!);
});

test("a closer kind of match always scores higher", () => {
  const texts = (name: string) => [name, name, "Provider"];
  const exact = score("opus", texts("Claude Opus 5.5"))!;
  const prefix = score("opu", texts("Claude Opus 5.5"))!;
  const substring = score("pus", texts("Claude Opus 5.5"))!;
  const initials = score("co", texts("Claude Opus 5.5"))!;
  const loose = score("cdeos", texts("Claude Opus 5.5"))!;
  const typo = score("opsu", texts("Claude Opus 5.5"))!;
  expect([exact, prefix, substring, initials, loose, typo].every((each) => each > 0)).toBe(true);
  expect([exact, prefix, substring, initials, loose, typo]).toEqual([...[exact, prefix, substring, initials, loose, typo]].sort((a, b) => b - a));
  expect(new Set([exact, prefix, substring, initials, loose, typo]).size).toBe(6);
});
