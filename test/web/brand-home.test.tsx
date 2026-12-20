// The sidebar's "desk" is the link home: from a page it returns to the chats
// view, and on the chats view it leaves the chat in focus alone.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { Sidebar } from "../../src/web/packages/threads/sidebar.tsx";
import { createStore } from "../../src/web/store.ts";
import { installDom } from "./dom.ts";

let dom: ReturnType<typeof installDom>;
let root: any;
const realLocation = (globalThis as any).location;

beforeEach(async () => {
  (globalThis as any).location = { hash: "" };
  const store = createStore();
  store.apply({ type: "synced", cursor: 0 });
  dom = installDom();
  const { createRoot } = await import("react-dom/client");
  root = createRoot(dom.container);
  await act(async () => root.render(<Sidebar store={store} active={null} defaultWorkspace="/home/me" version="" />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  dom.uninstall();
  (globalThis as any).location = realLocation;
});

const reactProps = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
function find(match: (node: any) => boolean, at: any = dom.container): any {
  if (match(at)) return at;
  for (const child of at.childNodes ?? []) {
    const found = find(match, child);
    if (found) return found;
  }
}
const brand = () => find((node) => node.tagName === "a" && node.attributes["aria-label"] === "desk home");
async function clickBrand() {
  let prevented = false;
  await act(async () => reactProps(brand()).onClick({ preventDefault: () => (prevented = true) }));
  return prevented;
}

test("the brand is a keyboard-reachable link named 'desk home'", () => {
  expect(brand().attributes.href).toBe("#");
  expect(brand().textContent).toBe("desk");
});

for (const page of ["#settings", "#imported", "#connect"]) {
  test(`from ${page} the brand clears the hash, which brings the chats view back`, async () => {
    (globalThis as any).location.hash = page;
    await clickBrand();
    expect(location.hash).toBe("");
  });
}

test("on a chat the brand leaves the URL and the focused chat as they are", async () => {
  (globalThis as any).location.hash = "#t-t1";
  expect(await clickBrand()).toBe(true);
  expect(location.hash).toBe("#t-t1");
});
