import { expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { definePackage, putBack, register, Slot, unregister } from "../../src/web/slots.tsx";
import { installDom } from "./dom.ts";

// The registry is shared by the whole page, so each test uses its own
// package ids and keys.

test("a keyed contribution renders only for its key", () => {
  register(
    definePackage({
      id: "test-keyed",
      slots: {
        "message.renderer": [
          { type: "test.hello", render: () => <p>hello renderer</p> },
          { type: "test.other", render: () => <p>other renderer</p> },
        ],
      },
    }),
  );
  const html = renderToStaticMarkup(<Slot name="message.renderer" keyedBy="test.hello" />);
  expect(html).toContain("hello renderer");
  expect(html).not.toContain("other renderer");
});

test("a slot falls back when no contribution matches", () => {
  const html = renderToStaticMarkup(
    <Slot name="tool.renderer" keyedBy="no_such_tool" props={{ word: "fallback" }} fallback={(props: { word: string }) => <p>{props.word}</p>} />,
  );
  expect(html).toBe("<p>fallback</p>");
});

test("a package-defined slot can be filled by another package", () => {
  function Board() {
    return <Slot name="board.card" keyedBy="note" props={{ text: "buy milk" }} />;
  }
  register(definePackage({ id: "board", defines: { "board.card": { kind: "many", keyedBy: "type" } }, slots: { "test.page": { render: Board } } }));
  register(definePackage({ id: "notes", slots: { "board.card": { type: "note", render: (props: { text: string }) => <li>{props.text}</li> } } }));
  expect(renderToStaticMarkup(<Board />)).toBe("<li>buy milk</li>");
});

test("a package can't redefine a core slot or another package's slot", () => {
  expect(() => register(definePackage({ id: "tool", defines: { "tool.renderer": { kind: "single" } } }))).toThrow("may not redefine the slot tool.renderer");
  register(definePackage({ id: "test-x", defines: { "test-x.y.card": { kind: "many" } } }));
  expect(() => register(definePackage({ id: "test-x.y", defines: { "test-x.y.card": { kind: "single" } } }))).toThrow("may not redefine");

  // The refused package registered nothing, so the core slot stays keyed.
  register(definePackage({ id: "test-tools", slots: { "tool.renderer": [{ name: "a", render: () => <p>a</p> }, { name: "b", render: () => <p>b</p> }] } }));
  expect(renderToStaticMarkup(<Slot name="tool.renderer" keyedBy="a" />)).toBe("<p>a</p>");
});

test("a throwing contribution is contained and its neighbours still render", async () => {
  function Broken(): never {
    throw new Error("boom");
  }
  register(definePackage({ id: "test-broken", slots: { "message.renderer": { type: "test.boom", render: Broken } } }));
  register(definePackage({ id: "test-fine", slots: { "message.renderer": { type: "test.boom", render: () => <p>still here</p> } } }));

  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container, { onCaughtError() {} });
    await act(async () => {
      root.render(<Slot name="message.renderer" keyedBy="test.boom" />);
    });
    expect(dom.container.textContent).toBe("test-broken failed: boom Retrystill here");
    await act(async () => {
      root.unmount();
    });
  } finally {
    // Left registered, the packages test registering the same ids fails when it runs after this file.
    unregister("test-broken");
    unregister("test-fine");
    dom.uninstall();
  }
});

test("an unregistered package's slots and contributions go, and it can register again", () => {
  const first = definePackage({ id: "test-again", defines: { "test-again.card": { kind: "many" } }, slots: { "test-again.card": { render: () => <p>first</p> } } });
  register(first);
  expect(renderToStaticMarkup(<Slot name="test-again.card" />)).toBe("<p>first</p>");
  unregister(first.id);
  expect(() => renderToStaticMarkup(<Slot name="test-again.card" />)).toThrow("no slot named test-again.card");
  register(definePackage({ ...first, slots: { "test-again.card": { render: () => <p>second</p> } } }));
  expect(renderToStaticMarkup(<Slot name="test-again.card" />)).toBe("<p>second</p>");
});

// Rendered with no props, a built-in contribution may throw; only a missing slot says this.
function isDefined(name: string): boolean {
  try {
    renderToStaticMarkup(<Slot name={name} />);
    return true;
  } catch (error) {
    return !String(error).includes(`no slot named ${name}`);
  }
}

test("every core slot in ui-packages.md is defined, so a package can fill it", () => {
  const core = ["shell", "panel", "page", "message.renderer", "tool.renderer", "event.action", "composer.action", "command", "keybinding", "settings.section", "theme", "status"];
  expect(core.filter((name) => !isDefined(name))).toEqual([]);
});

test("a panel renders only for its kind", () => {
  register(
    definePackage({
      id: "test-panels",
      slots: { panel: [{ kind: "test-notes", render: () => <p>notes panel</p> }, { kind: "test-other", render: () => <p>other panel</p> }] },
    }),
  );
  expect(renderToStaticMarkup(<Slot name="panel" keyedBy="test-notes" />)).toBe("<p>notes panel</p>");
});

test("turning off a package keeps the core slots that start with its name", () => {
  register(definePackage({ id: "tool", slots: { "tool.renderer": { name: "test-tool", render: () => <p>tool</p> } } }));
  unregister("tool");
  expect(isDefined("tool.renderer")).toBe(true);
});

// A page that is already showing a slot must change when a package leaves or
// returns, with no reload, and the returning package keeps its place.
test("a rendered slot follows a package turned off and on, in the package's own place", async () => {
  const mark = (id: string) => definePackage({ id, slots: { "test-order.mark": { render: () => <b>{id}</b> } } });
  const [a, b, c] = [mark("test-order-a"), mark("test-order-b"), mark("test-order-c")];
  const owner = definePackage({ id: "test-order", defines: { "test-order.mark": { kind: "many" } } });
  for (const pkg of [owner, a, b, c]) register(pkg);
  const dom = installDom();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container);
  try {
    await act(async () => root.render(<Slot name="test-order.mark" />));
    expect(dom.container.textContent).toBe("test-order-atest-order-btest-order-c");
    await act(async () => unregister("test-order-a"));
    expect(dom.container.textContent).toBe("test-order-btest-order-c");
    await act(async () => putBack(a));
    expect(dom.container.textContent).toBe("test-order-atest-order-btest-order-c");
  } finally {
    await act(async () => root.unmount());
    for (const pkg of [owner, a, b, c]) unregister(pkg.id);
    dom.uninstall();
  }
});
