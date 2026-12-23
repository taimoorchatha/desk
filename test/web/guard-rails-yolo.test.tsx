// YOLO's switches in Settings → Guard rails, and the red badge for YOLO in
// desk's own source. The server half is tested in test/http/guard-rails.test.ts.
import { act, type ReactNode } from "react";
import { afterAll, afterEach, expect, test } from "bun:test";
import { GuardRailsSection } from "../../src/web/packages/guard-rails/section.tsx";
import { reloadGuardRails, type YoloFields } from "../../src/web/packages/guard-rails/state.ts";
import { YoloBadge } from "../../src/web/packages/yolo/badge.tsx";
import { installDom } from "./dom.ts";
import { desk, fakeDesk, mount, on, restoreFetch, thread } from "./yolo-mount.tsx";

const realFetch = globalThis.fetch;
const shipped: YoloFields = { available: true, network: true, riskCheck: true, inDevCheckout: false, newChats: false, capTurns: 200, capTokens: 2_000_000, offAfterClosedMinutes: 10, minFreeGB: 2 };
const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];

// The package keeps one copy of the rows for the whole page; none is left for other files.
afterAll(async () => {
  serve(() => Response.json({ rails: [], versions: [] }));
  await reloadGuardRails();
  globalThis.fetch = realFetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  restoreFetch();
});

// A fake desk for the section: it answers every request with `answer` and records each one.
function serve(answer: () => Response) {
  const requests: { method: string; url: string; body?: unknown }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requests.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return answer();
  }) as typeof fetch;
  return requests;
}

async function renderSection(node: ReactNode) {
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(node));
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

const state = (yolo: YoloFields | null) => Response.json({ rails: [], versions: [], yolo });
const saveButton = (ui: { all(tag: string): any[] }) => ui.all("button").find((button) => button.textContent === "Save");

test("the section edits YOLO's switches: Save sends only what changed, and the page shows the answer", async () => {
  serve(() => state(shipped));
  const ui = await renderSection(<GuardRailsSection />);
  const checkboxes = () => ui.all("input").filter((input) => props(input).type === "checkbox");
  expect(props(saveButton(ui)).disabled).toBe(true);
  expect(checkboxes().map((box) => props(box).checked)).toEqual([true, true, true, false, false]);

  const requests = serve(() => state({ ...shipped, inDevCheckout: true, riskCheck: false, capTokens: 500_000 }));
  const [, , riskCheck, , inDevCheckout] = checkboxes();
  await act(async () => props(inDevCheckout).onChange({ target: { checked: true } }));
  await act(async () => props(riskCheck).onChange({ target: { checked: false } }));
  const cap = ui.all("input").find((input) => props(input).type === "number")!;
  await act(async () => props(cap).onChange({ target: { value: "500000" } }));
  expect(props(saveButton(ui)).disabled).toBe(false);
  await act(async () => void props(saveButton(ui)).onClick());

  // Only the changed fields go, so the file keeps every other field as it was.
  expect(requests).toEqual([{ method: "PUT", url: "/api/guard-rails/yolo", body: { riskCheck: false, inDevCheckout: true, capTokens: 500_000 } }]);
  expect(checkboxes().map((box) => props(box).checked)).toEqual([true, true, false, false, true]);
  expect(props(saveButton(ui)).disabled).toBe(true);
  await ui.done();
});

test("a refused write shows the server's words and leaves the form as the owner had it", async () => {
  serve(() => state(shipped));
  const ui = await renderSection(<GuardRailsSection />);
  const requests = serve(() => new Response("Nothing was written, because the result would not load", { status: 409 }));
  const box = ui.all("input").find((input) => props(input).type === "checkbox" && props(input).checked === false)!;
  await act(async () => props(box).onChange({ target: { checked: true } }));
  await act(async () => void props(saveButton(ui)).onClick());
  expect(requests).toEqual([{ method: "PUT", url: "/api/guard-rails/yolo", body: { newChats: true } }]);
  expect(ui.text()).toContain("Nothing was written, because the result would not load");
  expect(props(saveButton(ui)).disabled).toBe(false);
  await ui.done();
});

test("a permissions.json desk can't read shows no form", async () => {
  serve(() => state(null));
  const ui = await renderSection(<GuardRailsSection />);
  expect(ui.text()).not.toContain("YOLO's switches");
  await ui.done();
});

test("a YOLO chat in desk's own source has a red badge that says so; elsewhere it is amber", async () => {
  fakeDesk();
  const chat = thread(on("yolo"));
  desk.folder = { inOwnSource: true };
  let ui = await mount(chat.store, <YoloBadge thread="t1" />);
  expect(ui.text()).toContain("YOLO in desk's own source · 0 of 2.0M tokens");
  expect(ui.classOf("YOLO")).toBe("banner danger yolo-badge");
  await ui.unmount();

  desk.folder = {};
  ui = await mount(chat.store, <YoloBadge thread="t1" />);
  expect(ui.text()).not.toContain("own source");
  expect(ui.classOf("YOLO")).toBe("banner yolo-badge");
  await ui.unmount();
});
