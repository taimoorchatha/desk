// The model picker's button and popover: ARIA combobox and listbox, the
// keyboard, greyed-out rows that can't be picked, and 500 models drawn at once.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { ModelPicker } from "../../src/web/model-picker.tsx";
import { refreshProviders } from "../../src/web/models.ts";
import { installDom } from "./dom.ts";
import { emptyModelLists } from "./models-kit.ts";

const realFetch = globalThis.fetch;
const opus = { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 0, efforts: [] };
const sonnet = { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", contextWindow: 0, efforts: [] };
const haiku = { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", contextWindow: 0, efforts: [] };
const gpt = { id: "gpt-6-sol", name: "GPT-6 Sol", contextWindow: 0, efforts: [], provider: "openai-1" };
let dom: ReturnType<typeof installDom>;
let root: any;
let picked: string[];
let saved: Map<string, string>;

beforeEach(async () => {
  picked = [];
  saved = new Map();
  (globalThis as any).localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  globalThis.fetch = (async (path: string) => Response.json(path === "/api/providers" ? { presets: [], endpoints: [{ id: "openai-1", name: "OpenAI" }] } : [])) as any;
  await refreshProviders();
  Object.assign(globalThis, { innerWidth: 1000, innerHeight: 800 });
  dom = installDom();
  Object.getPrototypeOf(dom.container).getBoundingClientRect = () => ({ top: 700, bottom: 720, left: 900, right: 980 });
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  delete Object.getPrototypeOf(dom.container).getBoundingClientRect;
  dom.uninstall();
  for (const name of ["innerWidth", "innerHeight", "localStorage"]) delete (globalThis as any)[name];
  globalThis.fetch = realFetch;
  await emptyModelLists();
});

const reactProps = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function all(test: (node: any) => boolean, from: any = dom.container): any[] {
  const found = test(from) ? [from] : [];
  return [...found, ...(from.childNodes ?? []).flatMap((child: any) => all(test, child))];
}
const button = () => all((node) => node.attributes?.["aria-haspopup"] === "listbox")[0];
const input = () => all((node) => node.attributes?.role === "combobox")[0];
const options = () => all((node) => node.attributes?.role === "option");
const active = () => input().attributes["aria-activedescendant"];
const optionNamed = (name: string) => options().find((node) => node.textContent.startsWith(name));
const key = async (name: string) => {
  const event = { key: name, nativeEvent: { isComposing: false }, preventDefault() {}, stopped: false, stopPropagation() { this.stopped = true; } };
  await act(async () => reactProps(input()).onKeyDown(event));
  return event.stopped;
};

async function show(models: object[], pinned?: string) {
  const onChange = (value: string) => picked.push(value);
  await act(async () => root.render(<ModelPicker label="Model" models={models as any} value="claude-opus-5-5" pinned={pinned} onChange={onChange} />));
  await act(async () => reactProps(button()).onClick());
}

test("the button names the model and opens a focused combobox over a listbox, on the current model", async () => {
  await show([opus, sonnet, gpt], "anthropic");
  expect(button().attributes["aria-label"]).toBe("Model: Claude Opus 5.5");
  expect(button().attributes["aria-expanded"]).toBe("true");
  expect(button().textContent).toBe("Claude Opus 5.5Anthropic");
  expect((document as any).activeElement).toBe(input());
  const listbox = all((node) => node.attributes?.role === "listbox")[0];
  expect(input().attributes["aria-controls"]).toBe(listbox.attributes.id);
  expect(active()).toBe(optionNamed("Claude Opus 5.5").attributes.id);
  expect(optionNamed("Claude Opus 5.5").attributes["aria-selected"]).toBe("true");
});

test("arrows, Home and End move over the models that can be picked, and Enter picks and remembers", async () => {
  await show([opus, sonnet, haiku, gpt], "anthropic");
  expect(await key("ArrowDown")).toBe(true);
  expect(active()).toBe(optionNamed("Claude Sonnet 5.5").attributes.id);
  await key("End");
  expect(active()).toBe(optionNamed("Claude Haiku 5.5").attributes.id);
  await key("ArrowDown");
  expect(active()).toBe(optionNamed("Claude Haiku 5.5").attributes.id);
  await key("Home");
  await key("ArrowUp");
  expect(active()).toBe(optionNamed("Claude Opus 5.5").attributes.id);
  await key("ArrowDown");
  expect(await key("Enter")).toBe(true);
  expect(picked).toEqual(["claude-sonnet-5-5"]);
  expect(saved.get("desk.recentModels")).toBe('["claude-sonnet-5-5"]');
  expect(input()).toBeUndefined();
  expect((document as any).activeElement).toBe(button());
});

test("typing filters and moves to the first match; Esc closes without a change", async () => {
  await show([opus, sonnet, haiku]);
  await act(async () => reactProps(input()).onChange({ target: { value: "hai" } }));
  expect(options().map((node) => node.textContent)).toEqual(["Claude Haiku 5.5$0.1/$0.5"]);
  expect(active()).toBe(options()[0].attributes.id);
  expect(await key("a")).toBe(false);
  expect(await key("Escape")).toBe(true);
  expect(input()).toBeUndefined();
  expect(picked).toEqual([]);
  expect((document as any).activeElement).toBe(button());
});

test("another provider's model in a pinned chat is greyed out, says why, and can't be picked", async () => {
  await show([opus, gpt], "anthropic");
  const row = optionNamed("GPT-6 Sol");
  expect(row.attributes["aria-disabled"]).toBe("true");
  expect(all((node) => node.textContent === "Start a new chat to use OpenAI" && node.childNodes.length === 1)).toHaveLength(1);
  await act(async () => reactProps(row).onClick());
  expect(picked).toEqual([]);
  await act(async () => reactProps(optionNamed("Claude Opus 5.5")).onClick());
  expect(input()).toBeUndefined();
});

test("500 models open at once, 50 drawn per provider", async () => {
  const many = Array.from({ length: 500 }, (_, i) => ({ id: `m${i}`, name: `Model ${i}`, contextWindow: 0, efforts: [], provider: "openai-1" }));
  const started = performance.now();
  await show([opus, ...many]);
  expect(performance.now() - started).toBeLessThan(500);
  expect(options()).toHaveLength(51);
  expect(all((node) => node.textContent === "450 more; type to narrow" && node.childNodes.length === 1)).toHaveLength(1);
});

// Another pane's chat scrolls itself as it streams, which mustn't close this pane's picker.
test("only a scroll that moves the button closes the picker", async () => {
  const listeners = new Map<string, (e: object) => void>();
  (document as any).addEventListener = (type: string, listener: (e: object) => void) => listeners.set(type, listener);
  const element = Object.getPrototypeOf(dom.container);
  element.contains = function (node: any) {
    for (let at = node; at; at = at.parentNode) if (at === this) return true;
    return false;
  };
  try {
    await act(async () => root.render(<div><div className="pane" /><div className="pane"><ModelPicker label="Model" models={[opus] as any} value="claude-opus-5-5" onChange={() => {}} /></div></div>));
    await act(async () => reactProps(button()).onClick());
    const [otherPane, ownPane] = all((node) => node.attributes?.class === "pane");
    await act(async () => listeners.get("scroll")!({ target: otherPane }));
    expect(input()).toBeDefined();
    await act(async () => listeners.get("scroll")!({ target: ownPane }));
    expect(input()).toBeUndefined();
  } finally {
    delete element.contains;
  }
});
