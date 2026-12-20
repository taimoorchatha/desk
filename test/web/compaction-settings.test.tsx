// Settings → Long chats: shows desk's defaults for what the owner never set,
// saves only the compaction key, keeps keys it doesn't know, and shows the
// server's reason when a value is refused.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { compaction } from "../../src/web/packages/compaction/index.ts";
import { LongChatsSection } from "../../src/web/packages/compaction/settings.tsx";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));
const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];

async function render(file: Record<string, unknown>, refuse?: string) {
  const sent: any[] = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (init?.body) {
      if (refuse) return new Response(refuse, { status: 400 });
      const { settings } = JSON.parse(String(init.body));
      sent.push(settings);
      file = { ...file, ...settings };
    }
    return Response.json({ file });
  }) as typeof fetch;
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<LongChatsSection />));
  const find = (match: (node: any) => boolean) => {
    const found: any[] = [];
    const walk = (node: any) => (match(node) && found.push(node), node.childNodes?.forEach(walk));
    walk(dom.container);
    return found;
  };
  const labelled = (label: string) => find((node) => node.attributes?.["aria-label"] === label)[0];
  const button = (name: string) => find((node) => node.tagName === "button" && node.textContent === name)[0];
  const done = async () => (await act(async () => root.unmount()), dom.uninstall());
  return { dom, find, labelled, button, sent, done };
}

test("an empty file shows desk's defaults and Save writes only what the owner changed", async () => {
  const ui = await render({ theme: "x" });
  expect(props(ui.labelled("Percent of the window")).value).toBe("80");
  expect(props(ui.labelled("Most tokens")).value).toBe(400000);
  expect(props(ui.labelled("Percent of that point")).value).toBe("70");

  await act(async () => props(ui.labelled("Percent of the window")).onChange({ target: { value: "50" } }));
  await act(async () => props(ui.button("Save")).onClick());
  expect(ui.sent).toEqual([{ compaction: { at: 0.5 } }]);
  expect(ui.dom.container.textContent).toContain("Saved.");
  await ui.done();
});

test("turning automatic compaction off saves auto false and keeps the file's other compaction keys", async () => {
  const ui = await render({ compaction: { maxTokens: 100000, future: 1 } });
  const [auto] = ui.find((node) => node.tagName === "input" && props(node).type === "checkbox");
  expect(props(auto).checked).toBe(true);

  await act(async () => props(auto).onChange({ target: { checked: false } }));
  expect(props(ui.labelled("Most tokens")).disabled).toBe(true);
  await act(async () => props(ui.button("Save")).onClick());
  expect(ui.sent).toEqual([{ compaction: { maxTokens: 100000, future: 1, auto: false } }]);
  await ui.done();
});

test("a model's window is added, saved and removed", async () => {
  const ui = await render({ compaction: { windows: { "qwen3-coder:30b": 131072 } } });
  expect(props(ui.labelled("Model")).value).toBe("qwen3-coder:30b");

  await act(async () => props(ui.button("Add a model")).onClick());
  const [, second] = ui.find((node) => node.attributes?.["aria-label"] === "Model");
  const [, secondTokens] = ui.find((node) => node.attributes?.["aria-label"] === "Window in tokens");
  await act(async () => props(second).onChange({ target: { value: "local" } }));
  await act(async () => props(secondTokens).onChange({ target: { value: "8000" } }));
  await act(async () => props(ui.button("Save")).onClick());
  expect(ui.sent[0].compaction.windows).toEqual({ "qwen3-coder:30b": 131072, local: 8000 });

  await act(async () => props(ui.button("Remove")).onClick());
  await act(async () => props(ui.button("Save")).onClick());
  expect(ui.sent[1].compaction.windows).toEqual({ local: 8000 });
  await ui.done();
});

test("a value the server refuses is shown with its reason and not called saved", async () => {
  const ui = await render({}, "at: Too big: expected number to be <=0.95");
  await act(async () => props(ui.labelled("Percent of the window")).onChange({ target: { value: "200" } }));
  await act(async () => props(ui.button("Save")).onClick());
  expect(ui.dom.container.textContent).toContain("Too big");
  expect(ui.dom.container.textContent).not.toContain("Saved.");
  await ui.done();
});

test("an unknown flavour falls back to Summary with a note, and the section is registered", async () => {
  const ui = await render({ compaction: { flavour: "memory" } });
  expect(ui.dom.container.textContent).toContain('no "memory" flavour');
  await ui.done();
  expect(compaction.slots?.["settings.section"]).toBeDefined();
});
