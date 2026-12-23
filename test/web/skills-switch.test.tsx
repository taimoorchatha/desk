// "Skills run without asking" in Settings → Guard rails (#120): ticked as
// shipped, and each click writes the switch through the owner's route.
import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { GuardRailsSection } from "../../src/web/packages/guard-rails/section.tsx";
import { reloadGuardRails } from "../../src/web/packages/guard-rails/state.ts";
import { installDom } from "./dom.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
// The package keeps one copy of the rows for the whole page; none is left for other files.
afterAll(async () => {
  serve(true);
  await reloadGuardRails();
  globalThis.fetch = realFetch;
});

type Sent = { method: string; url: string; body?: { runWithoutAsking?: boolean } };

// A fake desk whose answer carries the switch as last written, and that records each request.
function serve(runWithoutAsking: boolean) {
  const requests: Sent[] = [];
  let saved = runWithoutAsking;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method: init?.method ?? "GET", url, body });
    if (body?.runWithoutAsking !== undefined) saved = body.runWithoutAsking;
    return Response.json({ rails: [], versions: [], skills: { runWithoutAsking: saved } });
  }) as typeof fetch;
  return requests;
}

async function render() {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<GuardRailsSection />));
  const boxes = () => {
    const found: any[] = [];
    const walk = (each: any) => {
      if (String(each.tagName).toLowerCase() === "input") found.push(each);
      each.childNodes?.forEach(walk);
    };
    walk(dom.container);
    return found;
  };
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { text: () => dom.container.textContent as string, boxes, done };
}

const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];

test("ticked as shipped; unticking and ticking each write the switch", async () => {
  const requests = serve(true);
  const ui = await render();
  expect(ui.text()).toContain("Skills run without asking");
  const box = () => ui.boxes()[0];
  expect(props(box()).checked).toBe(true);

  await act(async () => props(box()).onChange({ target: { checked: false } }));
  expect(requests.filter((each) => each.method === "PUT")).toEqual([{ method: "PUT", url: "/api/guard-rails/skills", body: { runWithoutAsking: false } }]);
  expect(props(box()).checked).toBe(false);

  await act(async () => props(box()).onChange({ target: { checked: true } }));
  expect(requests.filter((each) => each.method === "PUT").at(-1)).toEqual({ method: "PUT", url: "/api/guard-rails/skills", body: { runWithoutAsking: true } });
  expect(props(box()).checked).toBe(true);
  await ui.done();
});
