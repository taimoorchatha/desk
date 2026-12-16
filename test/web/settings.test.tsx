import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/web/app.tsx";
import { refreshModels } from "../../src/web/models.ts";
import { NewThreadDefaults } from "../../src/web/packages/settings/defaults.tsx";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

const MODELS = [
  { id: "opus", name: "Opus", contextWindow: 1, efforts: ["low", "high", "max"] },
  { id: "plain", name: "Plain", contextWindow: 1, efforts: [] },
];
const EFFECTIVE = { model: "opus", effort: "high", efforts: {}, workspace: "/home/me", title: "New thread", system: "Be brief." };

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// A fake server for /api/settings: it records each request and answers with
// whatever the test set last.
function fakeServer(first: object) {
  const requests: { method: string; url: string; body?: any }[] = [];
  let answer: object = first;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url === "/api/models") return Response.json(MODELS);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method: init?.method ?? "GET", url, body });
    return Response.json(answer);
  }) as typeof fetch;
  return { requests, answerWith: (next: object) => (answer = next) };
}

async function renderSection() {
  await refreshModels();
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  await act(async () => root.render(<NewThreadDefaults />));
  const find = (tag: string) => {
    const found: any[] = [];
    const walk = (node: any) => {
      if (node.tagName === tag) found.push(node);
      node.childNodes?.forEach(walk);
    };
    walk(dom.container);
    return found;
  };
  const props = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
  const done = async () => {
    await act(async () => root.unmount());
    dom.uninstall();
  };
  return { text: () => dom.container.textContent as string, find, props, done };
}

test("the Settings page shows the New threads section", () => {
  (globalThis as any).location = { hash: "#settings" };
  const html = renderToStaticMarkup(<App store={createStore()} />);
  expect(html).toContain("<h2>New threads</h2>");
});

test("Save sends the whole file back, keeps unknown keys, and drops an emptied field", async () => {
  const file = { defaults: { model: "opus", title: "Scratch" }, disabledTools: ["x"] };
  const server = fakeServer({ effective: { defaults: EFFECTIVE }, file, problem: null, versions: [] });
  const ui = await renderSection();
  const [model, effort] = ui.find("select");
  expect(ui.props(model).value).toBe("opus");
  expect(ui.props(effort).value).toBe("");
  const [workspace, title] = ui.find("input");
  // A field the file leaves unset shows what applies instead; a set one doesn't.
  expect(ui.props(workspace).placeholder).toBe("/home/me");
  expect(ui.props(title).placeholder).toBe("");
  await act(async () => ui.props(effort).onChange({ target: { value: "low" } }));
  await act(async () => ui.props(title).onChange({ target: { value: "" } }));
  await act(async () => ui.props(workspace).onChange({ target: { value: "/code" } }));
  server.answerWith({ effective: { defaults: EFFECTIVE }, file: { defaults: { model: "opus" } }, problem: null, versions: ["2026-12-16T10:00:00Z"] });
  const save = ui.find("button").find((button) => ui.props(button).children === "Save");
  expect(ui.text()).not.toContain("Saved.");
  await act(async () => ui.props(save).onClick());
  expect(ui.text()).toContain("2026-12-16T10:00:00Z");
  expect(ui.text()).toContain("Saved. New threads start with these.");
  // The next change clears it, so it never claims an unsaved edit was saved.
  await act(async () => ui.props(workspace).onChange({ target: { value: "/code2" } }));
  expect(ui.text()).not.toContain("Saved.");
  await ui.done();
  const sent = { settings: { defaults: { model: "opus", effort: "low", workspace: "/code" }, disabledTools: ["x"] } };
  expect(server.requests).toEqual([
    { method: "GET", url: "/api/settings", body: undefined },
    { method: "PUT", url: "/api/settings", body: sent },
  ]);
});

test("an effort per model offers only that model's levels, and a model without levels gets none", async () => {
  const server = fakeServer({ effective: { defaults: EFFECTIVE }, file: null, problem: null, versions: [] });
  const ui = await renderSection();
  const selects = ui.find("select");
  // Model, default effort, then one select for Opus only.
  expect(selects).toHaveLength(3);
  expect(ui.text()).toContain("Effort for Opus");
  expect(ui.text()).not.toContain("Effort for Plain");
  const options = ui.props(selects[2]).children[1].map((option: any) => option.props.value);
  expect(options).toEqual(["low", "high", "max"]);
  await act(async () => ui.props(selects[2]).onChange({ target: { value: "max" } }));
  const save = ui.find("button").find((button) => ui.props(button).children === "Save");
  await act(async () => ui.props(save).onClick());
  await ui.done();
  expect(server.requests[1]?.body).toEqual({ settings: { defaults: { efforts: { opus: "max" } } } });
});

test("a broken file shows its problem, and Restore posts the chosen version", async () => {
  const versions = ["2026-12-15T09:00:00Z", "2026-12-14T09:00:00Z"];
  const server = fakeServer({ effective: { defaults: EFFECTIVE }, file: null, problem: "line 3: unexpected }", versions });
  const ui = await renderSection();
  expect(ui.text()).toContain("line 3: unexpected }");
  const restores = ui.find("button").filter((button) => ui.props(button).children === "Restore");
  await act(async () => ui.props(restores[1]).onClick());
  await ui.done();
  expect(server.requests[1]).toEqual({ method: "POST", url: "/api/settings/restore", body: { stamp: "2026-12-14T09:00:00Z" } });
});

test("a fetch that fails shows that desk can't be reached", async () => {
  fakeServer({ effective: { defaults: EFFECTIVE }, file: null, problem: null, versions: [] });
  const ui = await renderSection();
  globalThis.fetch = (async () => {
    throw new TypeError("Failed to fetch");
  }) as unknown as typeof fetch;
  const save = ui.find("button").find((button) => ui.props(button).children === "Save");
  await act(async () => ui.props(save).onClick());
  expect(ui.text()).toContain("Can't reach desk: Failed to fetch");
  await ui.done();
});

test("a saved per-model effort the model doesn't take stays visible", async () => {
  const file = { defaults: { efforts: { opus: "medium" } } };
  fakeServer({ effective: { defaults: EFFECTIVE }, file, problem: null, versions: [] });
  const ui = await renderSection();
  const select = ui.find("select")[2];
  const options = ui.find("option").filter((option) => option.parentNode === select);
  const values = options.map((option) => ui.props(option).value);
  expect(ui.props(select).value).toBe("medium");
  expect(values).toEqual(["", "low", "high", "max", "medium"]);
  expect(options[4].textContent).toBe("medium (not taken by Opus)");
  await ui.done();
});
