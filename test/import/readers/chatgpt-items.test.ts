import { expect, test } from "bun:test";
import type { ImportedChat } from "../../../src/import/form.ts";
import { nodeItems, type Walk } from "../../../src/import/readers/chatgpt-items.ts";

const chat = (): ImportedChat => ({ source: "chatgpt", id: "c", items: [], skipped: {} });
const walk = (): Walk => ({ thinking: "", lastCall: undefined, files: new Map([["file-a1-pic.webp", "/export/file-a1-pic.webp"]]) });
const node = (role: string, content: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id: "n1", author: { role }, content, ...extra });

test("a reasoning recap waits for the next assistant message", () => {
  const state = walk();
  expect(nodeItems(node("assistant", { content_type: "reasoning_recap", content: "Thought for 4s" }), chat(), state)).toEqual([]);
  const [reply] = nodeItems(node("assistant", { content_type: "text", parts: ["Done."] }), chat(), state);
  expect(reply).toMatchObject({ role: "assistant", text: "Done.", thinking: "Thought for 4s" });
  expect(state.thinking).toBe("");
});

test("an execution output answers the last code call, and a time is turned into ISO", () => {
  const state = walk();
  const [call] = nodeItems(node("assistant", { content_type: "code", text: "1+1" }, { id: "k1", create_time: 1772442000 }), chat(), state);
  const [result] = nodeItems(node("tool", { content_type: "execution_output", text: "2" }), chat(), state);
  expect(call).toMatchObject({ kind: "call", id: "k1", name: "code", at: "2026-03-02T09:00:00.000Z" });
  expect(result).toMatchObject({ kind: "result", call: "k1", output: "2" });
});

test("a tool's note is dropped, an image it made is kept as the assistant's, and unknown content is counted", () => {
  const skipped = chat();
  expect(nodeItems(node("tool", { content_type: "text", parts: ["DALL-E displayed 1 images."] }), skipped, walk())).toEqual([]);
  const image = { content_type: "image_asset_pointer", asset_pointer: "file-service://file-a1" };
  const [made] = nodeItems(node("tool", { content_type: "multimodal_text", parts: ["note", image] }), skipped, walk());
  expect(made).toMatchObject({ role: "assistant", text: "", files: [{ mime: "image/webp", from: { path: "/export/file-a1-pic.webp" } }] });
  expect(nodeItems(node("assistant", { content_type: "system_error" }), skipped, walk())).toEqual([]);
  expect(skipped.skipped).toEqual({ "tool message": 1, "system_error content": 1 });
});
