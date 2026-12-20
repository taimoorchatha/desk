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

test("typing orders each section by how close the match is, and finds typos and run-together words", () => {
  const mini = { id: "gpt-5-mini", name: "GPT-5 mini", contextWindow: 0, efforts: [], provider: "openai-1" };
  const full = { id: "gpt-5", name: "GPT-5", contextWindow: 0, efforts: [], provider: "openai-1" };
  const nano = { id: "gpt-5-nano", name: "GPT-5 nano", contextWindow: 0, efforts: [], provider: "openai-1" };
  const all = [mini, full, nano, opus, sonnet] as any[];
  const find = (query: string) => values(sectionsFor({ models: all, providers: null, query, recent: [] }));
  expect(find("sonet")).toEqual(["claude-sonnet-5-5"]);
  expect(find("op55")).toEqual(["claude-opus-5-5"]);
  expect(find("gpt 5 mini")).toEqual(["openai-1/gpt-5-mini"]);
  expect(find("gpt5mini")).toEqual(["openai-1/gpt-5-mini"]);
  // The exact word "5" beats "5.5" matched loosely, and the full-name matches stay ahead of the rest.
  expect(find("gpt5")).toEqual(["openai-1/gpt-5", "openai-1/gpt-5-mini", "openai-1/gpt-5-nano"]);
  expect(find("claude 5.5")).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
  expect(find("sonnet opus")).toEqual([]);
});

test("a close match moves up within its provider, and the default entry still matches", () => {
  const pricey = { id: "x/max-opus-fan", name: "Max Opus Fan", contextWindow: 0, efforts: [], provider: "openrouter-1" };
  const exact = { id: "x/opus", name: "Opus", contextWindow: 0, efforts: [], provider: "openrouter-1" };
  const sections = sectionsFor({ models: [pricey, exact] as any[], providers, query: "opus", recent: [], empty: "Desk's default" });
  expect(values(sections)).toEqual(["openrouter-1/x/opus", "openrouter-1/x/max-opus-fan"]);
  const withEmpty = sectionsFor({ models: [opus] as any[], providers, query: "defalt", recent: [], empty: "Desk's default" });
  expect(withEmpty.map((section) => section.id)).toEqual(["empty"]);
  const recent = sectionsFor({ models: [pricey, exact] as any[], providers, query: "opus", recent: ["openrouter-1/x/max-opus-fan", "openrouter-1/x/opus"] });
  expect(recent[0]!.id).toBe("recent");
  expect(values(recent)).toEqual(["openrouter-1/x/opus", "openrouter-1/x/max-opus-fan"]);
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
  const typedAt = performance.now();
  const typed = sectionsFor({ models: many as any[], providers, query: "m499", recent: [] });
  expect(performance.now() - typedAt).toBeLessThan(100);
  expect(typed[0]!.rows[0]!.value).toBe("openrouter-1/m499");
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

test("a model named like its provider beats the others in that provider's group", () => {
  const gemma = { id: "gemma-2-9b", name: "gemma-2-9b", contextWindow: 0, efforts: [], provider: "llamacpp-1" };
  const llama = { id: "llama-3.1-8b-instruct", name: "llama-3.1-8b-instruct", contextWindow: 0, efforts: [], provider: "llamacpp-1" };
  const find = (query: string) => values(sectionsFor({ models: [gemma, llama] as any[], providers, query, recent: [] }));
  expect(find("llama")).toEqual(["llamacpp-1/llama-3.1-8b-instruct", "llamacpp-1/gemma-2-9b"]);
  expect(find("llama.cpp gemma")).toEqual(["llamacpp-1/gemma-2-9b"]);
});
