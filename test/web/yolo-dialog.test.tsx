// The first-time explanation's words and numbers, and the token format the
// badge and notices share (docs/spec/yolo.md, YD1).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { markExplained, wasExplained, YoloDialog } from "../../src/web/packages/yolo/dialog.tsx";
import { formatTokens } from "../../src/web/packages/yolo/info.ts";
import { mount, thread } from "./yolo-mount.tsx";

const globals = globalThis as any;
beforeEach(() => {
  const kept = new Map<string, string>();
  globals.localStorage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value) };
});
afterEach(() => {
  delete globals.localStorage;
});

test("tokens read as 340k, 2.0M and 2.03M", () => {
  expect([formatTokens(950), formatTokens(340_400), formatTokens(2_000_000), formatTokens(2_030_000), formatTokens(2_300_000)]).toEqual(["950", "340k", "2.0M", "2.03M", "2.3M"]);
});

test("each mode is explained once in this browser", () => {
  expect(wasExplained("yolo")).toBe(false);
  markExplained("yolo");
  expect(wasExplained("yolo")).toBe(true);
  expect(wasExplained("yolo_network")).toBe(false);
});

test("the dialog says what the owner's settings say, and adds the network paragraph only for YOLO + network", async () => {
  const setting = { available: true, capTokens: 500_000, offAfterClosedMinutes: 3 };
  const plain = await mount(thread().store, <YoloDialog mode="yolo" setting={setting} onAccept={() => {}} onCancel={() => {}} />);
  expect(plain.text()).toContain("It ends at 500k tokens, when the disk runs low, or 3 minutes after you close this chat");
  expect(plain.text()).not.toContain("reach the internet");
  await plain.unmount();

  const network = await mount(thread().store, <YoloDialog mode="yolo_network" setting={setting} onAccept={() => {}} onCancel={() => {}} />);
  expect(network.text()).toContain("Pushes, deploys and installs can't be rewound.");
  await network.unmount();
});

// Rewind records git-ignored files since A1-11, so the dialog can't say it doesn't.
test("the dialog names what rewind can't undo as .env files and rebuildable folders", async () => {
  const setting = { available: true, capTokens: 500_000, offAfterClosedMinutes: 3 };
  const ui = await mount(thread().store, <YoloDialog mode="yolo" setting={setting} onAccept={() => {}} onCancel={() => {}} />);
  expect(ui.text()).toContain("Rewind undoes file changes step by step, but not .env files or folders a build or install makes again (like node_modules or target)");
  expect(ui.text()).not.toContain("but not git-ignored files");
  expect(ui.text()).not.toContain("changes to git-ignored files");
  expect(ui.text()).toContain("changes to files checkpoints don't keep (nested repos, .git, .env files, folders like node_modules or build)");
  await ui.unmount();
});
