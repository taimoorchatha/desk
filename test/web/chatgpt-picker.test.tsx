// The model picker says ChatGPT's models use the plan, even when they are the only group.
import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelOptions } from "../../src/web/model-options.tsx";
import { refreshProviders } from "../../src/web/models.ts";
import { emptyModelLists } from "./models-kit.ts";

const realFetch = globalThis.fetch;
const claude = { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1, efforts: [] };
const sol = { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", contextWindow: 1, efforts: [], provider: "chatgpt" };

afterEach(async () => {
  await emptyModelLists();
  globalThis.fetch = realFetch;
});

async function optionsFor(models: object[], pinned?: string): Promise<string> {
  globalThis.fetch = (async () => Response.json({ presets: [], endpoints: [{ id: "chatgpt", name: "ChatGPT" }] })) as any;
  await refreshProviders();
  return renderToStaticMarkup(<ModelOptions models={models as any} pinned={pinned} />);
}

test("ChatGPT's group says it uses the plan", async () => {
  expect(await optionsFor([claude, sol])).toContain('<optgroup label="ChatGPT · Using ChatGPT plan">');
});

test("a desk with only ChatGPT's models still shows the group and the line", async () => {
  expect(await optionsFor([sol])).toContain('<optgroup label="ChatGPT · Using ChatGPT plan"><option value="chatgpt/gpt-6.2-sol">GPT-6.2 Sol</option>');
});

test("a chat pinned elsewhere names ChatGPT without the line, and a lone Claude group stays flat", async () => {
  expect(await optionsFor([claude, sol], "anthropic")).toContain('<optgroup label="Start a new chat to use ChatGPT">');
  expect(await optionsFor([claude])).toBe('<option value="claude-opus-5-5">Claude Opus 5.5</option>');
});
