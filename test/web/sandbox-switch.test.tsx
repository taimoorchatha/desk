// "Run commands in the sandbox" in Settings → Guard rails: on as shipped,
// turning it off asks first in words that say what it exposes, only the yes
// writes, and the page's banner and badge are told when it changes.
import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { GUARD_RAILS_CHANGED } from "../../src/web/api.ts";
import { GuardRailsSection } from "../../src/web/packages/guard-rails/section.tsx";
import { reloadGuardRails } from "../../src/web/packages/guard-rails/state.ts";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
// The package keeps one copy of the rows for the whole page; none is left for other files.
afterAll(async () => {
  serve({ on: true, shellOff: false });
  await reloadGuardRails();
  globalThis.fetch = realFetch;
});

// A fake desk whose answer carries the switch as given, and that records each request.
function serve(sandbox: { on: boolean; shellOff: boolean }) {
  const requests: { method: string; url: string; body?: unknown }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method: init?.method ?? "GET", url, body });
    const on = body?.on ?? sandbox.on;
    return Response.json({ rails: [], versions: [], sandbox: { ...sandbox, on } });
  }) as typeof fetch;
  return requests;
}

async function render() {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<GuardRailsSection />));
  const all = (tag: string) => {
    const found: any[] = [];
    const walk = (each: any) => {
      if (each.tagName === tag) found.push(each);
      each.childNodes?.forEach(walk);
    };
    walk(dom.container);
    return found;
  };
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { text: () => dom.container.textContent as string, all, done };
}

const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
const puts = (requests: { method: string; url: string; body?: unknown }[]) => requests.filter((each) => each.method === "PUT");

test("on as shipped; unticking asks first, Cancel writes nothing, and the yes turns it off and tells the page", async () => {
  const requests = serve({ on: true, shellOff: false });
  const ui = await render();
  const box = () => ui.all("input").find((each) => props(each).type === "checkbox");
  const button = (text: string) => ui.all("button").find((each) => each.textContent === text);
  expect(ui.text()).toContain("Run commands in the sandbox");
  expect(props(box()).checked).toBe(true);
  // Before anything is chosen, the row says which programs follow it and which need a restart.
  expect(ui.text()).toContain("It applies to commands started from now on.");
  expect(ui.text()).toContain("keeps the sandbox it started with until it restarts");

  await act(async () => props(box()).onChange({ target: { checked: false } }));
  expect(ui.text()).toContain("Turn the sandbox off? Every command a chat runs will run as you, able to read and change every file in your home folder (SSH keys and .env files too), use the network");
  expect(puts(requests)).toEqual([]);
  await act(async () => props(button("Cancel")).onClick());
  expect(ui.text()).not.toContain("Turn the sandbox off?");
  expect(props(box()).checked).toBe(true);
  expect(puts(requests)).toEqual([]);

  let announced = 0;
  const count = () => (announced += 1);
  window.addEventListener(GUARD_RAILS_CHANGED, count);
  await act(async () => props(box()).onChange({ target: { checked: false } }));
  await act(async () => props(button("Yes, turn it off")).onClick());
  expect(puts(requests)).toEqual([{ method: "PUT", url: "/api/guard-rails/sandbox", body: { on: false } }]);
  expect(props(box()).checked).toBe(false);
  expect(announced).toBe(1);

  // Back on needs no question.
  await act(async () => props(box()).onChange({ target: { checked: true } }));
  expect(puts(requests).at(-1)).toEqual({ method: "PUT", url: "/api/guard-rails/sandbox", body: { on: true } });
  expect(announced).toBe(2);
  window.removeEventListener(GUARD_RAILS_CHANGED, count);
  await ui.done();
});

test("with DESK_UNSANDBOXED=1 the section says the shell wins for this run", async () => {
  serve({ on: true, shellOff: true });
  const ui = await render();
  expect(ui.text()).toContain("desk was started with DESK_UNSANDBOXED=1, so commands run with no sandbox this run whatever this says.");
  await ui.done();
});
