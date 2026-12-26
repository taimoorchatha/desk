// The updates package: a muted "Update available" whose popover shows the
// command, and the daily check's switch in Settings, on by default.
import { afterEach, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { UpdateAvailable } from "../../src/web/packages/updates/status.tsx";
import { UpdateCheckSwitch } from "../../src/web/packages/updates/switch.tsx";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));
const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];

// Answers /api/update with update, and /api/settings with file, keeping what a PUT sends.
async function render(element: ReactNode, answers: { update?: unknown; file?: Record<string, unknown> }) {
  const asked: string[] = [];
  const sent: unknown[] = [];
  let file = answers.file ?? {};
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    asked.push(`${init?.method ?? "GET"} ${url}`);
    if (url.endsWith("/api/update")) return Response.json(answers.update);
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
  await act(async () => root.render(element));
  const find = (tag: string) => {
    const found: any[] = [];
    const walk = (node: any) => (node.tagName === tag && found.push(node), node.childNodes?.forEach(walk));
    walk(dom.container);
    return found[0];
  };
  const done = async () => (await act(async () => root.unmount()), dom.uninstall());
  return { container: dom.container, find, asked, sent, done };
}

test("a known newer release shows a muted line whose popover gives the command", async () => {
  const ui = await render(<UpdateAvailable />, { update: { available: "0.2.0", check: true } });
  expect(ui.find("summary").textContent).toBe("Update available: v0.2.0");
  expect(ui.find("details").attributes.class).toBe("update-available");
  expect(ui.find("p").textContent).toContain("Run desk update in a terminal");
  expect(ui.asked).toEqual(["GET /api/update"]);
  await ui.done();
});

test("under Homebrew the popover says brew upgrade desk, not desk update", async () => {
  const ui = await render(<UpdateAvailable />, { update: { available: "0.2.0", check: true, homebrew: true } });
  expect(ui.find("p").textContent).toContain("brew upgrade desk");
  expect(ui.find("p").textContent).not.toContain("desk update");
  await ui.done();
});

test("with no newer release, or the check off, nothing shows", async () => {
  for (const update of [{ available: null, check: true }, { available: null, check: false }]) {
    const ui = await render(<UpdateAvailable />, { update });
    expect(ui.container.textContent).toBe("");
    await ui.done();
  }
});

test("the switch is on by default, says it contacts GitHub, and saves only updates.check", async () => {
  const ui = await render(<UpdateCheckSwitch />, { file: { chatgpt: { background: true } } });
  expect(ui.container.textContent).toContain("Check for updates once a day");
  expect(ui.container.textContent).toContain("desk asks GitHub");
  const box = ui.find("input");
  expect(props(box).checked).toBe(true);

  await act(async () => props(box).onChange({ target: { checked: false } }));
  expect(ui.sent).toEqual([{ updates: { check: false } }]);
  expect(props(ui.find("input")).checked).toBe(false);
  await ui.done();
});
