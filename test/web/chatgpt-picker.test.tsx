// The model picker says ChatGPT's models use the plan, even when they are the only group.
import { expect, test } from "bun:test";
import { sectionsFor } from "../../src/web/model-picker.tsx";

const claude = { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1, efforts: [] };
const sol = { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", contextWindow: 1, efforts: [], provider: "chatgpt" };

const providers = { presets: [], endpoints: [{ id: "chatgpt", name: "ChatGPT" }] } as any;
const groups = (models: object[], pinned?: string) =>
  sectionsFor({ models: models as any, providers, pinned, query: "", recent: [] }).map((section) => [section.label, section.note, section.rows.map((row) => row.name)]);

test("ChatGPT's group says it uses the plan", () => {
  expect(groups([claude, sol])).toContainEqual(["ChatGPT · Using ChatGPT plan", null, ["GPT-6.2 Sol"]]);
});

test("a desk with only ChatGPT's models still shows the group and the line", () => {
  expect(groups([sol])).toEqual([["ChatGPT · Using ChatGPT plan", null, ["GPT-6.2 Sol"]]]);
});

test("a chat pinned elsewhere keeps the line and says a new chat is needed, and a lone Claude group stays flat", () => {
  expect(groups([claude, sol], "anthropic")).toContainEqual(["ChatGPT · Using ChatGPT plan", "Start a new chat to use ChatGPT", ["GPT-6.2 Sol"]]);
  expect(groups([claude])).toEqual([[null, null, ["Claude Opus 5.5"]]]);
});
