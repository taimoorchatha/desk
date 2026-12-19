import { expect, test } from "bun:test";
import type { ImportedChat } from "../../../src/import/form.ts";
import { entryItems } from "../../../src/import/readers/pi-items.ts";

const chat = (): ImportedChat => ({ source: "pi", id: "s", items: [], skipped: {} });
const message = (body: Record<string, unknown>) => ({ type: "message", id: "e1", message: body });
const HASH = "a".repeat(64);

test("a blob reference points into the blob folder, and a bad one stays a missing file", () => {
  const user = (data: string) => message({ role: "user", content: [{ type: "image", data, mimeType: "image/png" }] });
  const files = (data: string) => (entryItems(user(data), chat(), "/agent/blobs")[0] as { files: unknown[] }).files;
  expect(files(`blob:sha256:${HASH}`)).toEqual([{ name: "image", mime: "image/png", from: { path: `/agent/blobs/${HASH}` } }]);
  expect(files("blob:sha256:../../etc/passwd")).toEqual([{ name: "image", mime: "image/png", from: { base64: "blob:sha256:../../etc/passwd" } }]);
  expect((entryItems(user(`blob:sha256:${HASH}`), chat(), undefined)[0] as { files: unknown[] }).files).toEqual([{ name: "image", mime: "image/png", from: { missing: `blob:sha256:${HASH}` } }]);
});

test("a bash run is a call and its result, and a cancelled one is an error", () => {
  const items = entryItems(message({ role: "bashExecution", command: "sleep 9", output: "", cancelled: true }), chat(), undefined);
  expect(items).toEqual([
    { kind: "call", id: "bash-e1", name: "bash", input: '{"command":"sleep 9"}', at: undefined },
    { kind: "result", call: "bash-e1", status: "error", output: "", at: undefined },
  ]);
});

test("summaries become system notes, and what is not the conversation is counted", () => {
  const skipped = chat();
  expect(entryItems({ type: "branch_summary", summary: "Tried X." }, skipped, undefined)).toEqual([{ kind: "message", role: "system", text: "Summary of another branch of this chat:\nTried X.", at: undefined }]);
  expect(entryItems(message({ role: "custom", content: "x" }), skipped, undefined)).toEqual([]);
  expect(entryItems({ type: "label", targetId: "x" }, skipped, undefined)).toEqual([]);
  expect(skipped.skipped).toEqual({ "custom message": 1, label: 1 });
});
