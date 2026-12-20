// The switch for ChatGPT's background use in Settings: off by default, shown
// once ChatGPT is set up, and saved as chatgpt.background alone.
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ChatGptBackground } from "../../src/web/packages/settings/chatgpt-background.tsx";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));
const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
const chatgpt = { id: "chatgpt", name: "ChatGPT", kind: "chatgpt", baseUrl: "https://api.openai.com/v1" };

async function render(file: Record<string, unknown>) {
  const sent: unknown[] = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (init?.body) {
      const { settings } = JSON.parse(String(init.body));
      sent.push(settings);
      file = { ...file, ...settings };
    }
    return Response.json({ file });
  }) as typeof fetch;
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<ChatGptBackground />));
  const boxes: any[] = [];
  const walk = (node: any) => (node.tagName === "input" && boxes.push(node), node.childNodes?.forEach(walk));
  walk(dom.container);
  const done = async () => (await act(async () => root.unmount()), dom.uninstall());
  return { text: dom.container.textContent as string, box: boxes[0], sent, done };
}

test("off by default, and turning it on saves only chatgpt.background", async () => {
  const ui = await render({ endpoints: [chatgpt] });
  expect(ui.text).toContain("Let ChatGPT chats run in the background");
  expect(props(ui.box).checked).toBe(false);

  await act(async () => props(ui.box).onChange({ target: { checked: true } }));
  expect(ui.sent).toEqual([{ chatgpt: { background: true } }]);
  expect(props(ui.box).checked).toBe(true);
  await ui.done();
});

// Settings lists the section either way, so it never opens on an empty page.
test("without a ChatGPT endpoint the section offers no switch and says where to add one", async () => {
  const ui = await render({ endpoints: [{ ...chatgpt, id: "openai", kind: "openai" }] });
  expect(ui.text).toBe("ChatGPTAdd ChatGPT under Model providers to choose this.");
  expect(ui.box).toBeUndefined();
  await ui.done();
});
