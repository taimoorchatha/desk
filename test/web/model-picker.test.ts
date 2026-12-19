// What the model picker lists: filtered by what is typed, recent picks first,
// another provider's models greyed out in a pinned chat, and a cap that keeps
// a 500-model list instant.
import { afterEach, expect, test } from "bun:test";
import { rememberModel, recentModels, sectionsFor, shortName } from "../../src/web/model-picker.tsx";
import type { Providers } from "../../src/web/models.ts";

const opus = { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1_000_000, efforts: [] };
const sonnet = { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", contextWindow: 200_000, efforts: [] };
const free = { id: "qwen/coder:free", name: "Qwen: Coder (free)", contextWindow: 32_768, efforts: [], provider: "openrouter-1", tools: "native" };
const paid = { id: "qwen/max", name: "Qwen: Max", contextWindow: 0, efforts: [], provider: "openrouter-1", tools: "none" };
const local = { id: "gemma", name: "gemma", contextWindow: 0, efforts: [], provider: "llamacpp-1", tools: "unknown" };
const endpoint = (id: string, name: string, kind: string, baseUrl: string) => ({ id, name, kind, baseUrl, hasKey: true, keySource: null, reachable: true, error: null, warning: null });
const providers = {
  presets: [],
  endpoints: [endpoint("openrouter-1", "OpenRouter", "openrouter", "https://openrouter.ai/api/v1"), endpoint("llamacpp-1", "llama.cpp", "llamacpp", "http://127.0.0.1:9931/v1")],
} as unknown as Providers;
const models = [opus, sonnet, free, paid, local] as any[];
const build = (more: object = {}) => sectionsFor({ models, providers, query: "", recent: [], ...more });
const values = (sections: ReturnType<typeof sectionsFor>) => sections.flatMap((section) => section.rows.map((row) => row.value));

afterEach(() => {
  delete (globalThis as any).localStorage;
});

test("every typed word must match the name, id or provider", () => {
  expect(values(build({ query: "OPUS" }))).toEqual(["claude-opus-5-5"]);
  expect(values(build({ query: "openrouter qwen max" }))).toEqual(["openrouter-1/qwen/max"]);
  expect(values(build({ query: "anthropic" }))).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
  expect(build({ query: "nothing like it" })).toEqual([]);
});

test("recent picks come first, once, and the groups still follow", () => {
  const sections = build({ recent: ["llamacpp-1/gemma", "claude-sonnet-5-5", "gone"] });
  expect(sections.map((section) => section.label)).toEqual(["Recent", "Anthropic", "OpenRouter"]);
  expect(values(sections)).toEqual(["llamacpp-1/gemma", "claude-sonnet-5-5", "claude-opus-5-5", "openrouter-1/qwen/coder:free", "openrouter-1/qwen/max"]);
});

test("in a pinned chat the other providers' models are greyed out with one line, and never recent", () => {
  const sections = build({ pinned: "openrouter-1", recent: ["claude-opus-5-5"] });
  expect(sections.map((section) => section.label)).toEqual(["OpenRouter", "Anthropic", "llama.cpp"]);
  expect(sections[0]!.rows.every((row) => !row.disabled)).toBe(true);
  expect(sections[1]!.note).toBe("Start a new chat to use Anthropic");
  expect(sections[1]!.rows.every((row) => row.disabled)).toBe(true);
  expect(sections[0]!.note).toBeNull();
});

test("each row's muted meta says only what desk knows: price, free or local, and context", () => {
  const meta = Object.fromEntries(build().flatMap((section) => section.rows.map((row) => [row.value, row.meta])));
  expect(meta).toEqual({
    "claude-opus-5-5": "$4/$20 · 1M",
    "claude-sonnet-5-5": "$2/$10 · 200k",
    "openrouter-1/qwen/coder:free": "free · 33k",
    "openrouter-1/qwen/max": "no tools",
    "llamacpp-1/gemma": "local",
  });
  expect(build()[0]!.rows[0]!.detail).toBe("$4 in, $20 out per 1M tokens (estimated) · 1M context");
});

test("a browser without URL.parse (Safari 17) still lists an added provider's models", () => {
  const parse = Object.getOwnPropertyDescriptor(URL, "parse")!;
  delete (URL as any).parse;
  try {
    const meta = build().flatMap((section) => section.rows.map((row) => row.meta));
    expect(meta).toContain("local");
  } finally {
    Object.defineProperty(URL, "parse", parse);
  }
});

test("one provider needs no group name, but ChatGPT's keeps its plan line; the empty choice comes first", () => {
  const alone = sectionsFor({ models: [opus, sonnet] as any[], providers, query: "", recent: [], empty: "Desk's default" });
  expect(alone.map((section) => section.label)).toEqual([null, null]);
  expect(alone[0]!.rows[0]).toMatchObject({ value: "", name: "Desk's default" });
  const chatgpt = sectionsFor({ models: [{ ...opus, provider: "chatgpt" }] as any[], providers, query: "", recent: [] });
  expect(chatgpt[0]!.label).toBe("chatgpt · Using ChatGPT plan");
});

test("500 models draw 50 rows per provider and count the rest", () => {
  const many = Array.from({ length: 500 }, (_, i) => ({ id: `m${i}`, name: `Model ${i}`, contextWindow: 0, efforts: [], provider: "openrouter-1" }));
  const started = performance.now();
  const sections = sectionsFor({ models: [opus, ...many] as any[], providers, query: "", recent: [] });
  expect(performance.now() - started).toBeLessThan(50);
  expect(sections.map((section) => [section.rows.length, section.more])).toEqual([[1, 0], [50, 450]]);
  expect(sectionsFor({ models: many as any[], providers, query: "m499", recent: [] })[0]!.rows.map((row) => row.value)).toEqual(["openrouter-1/m499"]);
});

test("the last five picks are kept, newest first, and a hand-edited list is checked", () => {
  const saved = new Map<string, string>();
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  for (const value of ["a", "b", "c", "d", "e", "f", "b"]) rememberModel(value);
  expect(recentModels()).toEqual(["b", "f", "e", "d", "c"]);
  saved.set("desk.recentModels", '{"not":"a list"}');
  expect(recentModels()).toEqual([]);
  expect(shortName("Qwen: Coder (free)")).toBe("Coder (free)");
});
