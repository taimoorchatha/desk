import { expect, test } from "bun:test";
import { join } from "node:path";
import { chatgptReader } from "../../../src/import/readers/chatgpt.ts";
import { readAll } from "./helpers.ts";

const folder = join(import.meta.dir, "..", "fixtures", "chatgpt");

test("an export has no default place, so find reports nothing", () => {
  expect(chatgptReader.find("/nowhere", {})).toBeUndefined();
});

test("the chat is the walk from current_node, even where children are missing", async () => {
  const { chats } = await readAll(chatgptReader, folder);
  const chat = chats.find((found) => found.id === "conv-0001")!;
  expect(chat).toMatchObject({ source: "chatgpt", title: "Pixel question", model: "model-g", createdAt: "2026-03-02T09:00:00.500Z", updatedAt: "2026-03-02T09:01:40.000Z" });

  const shape = chat.items.map((item) => (item.kind === "message" ? `${item.role}:${item.text.slice(0, 8)}` : item.kind === "call" ? `call:${item.name}` : `result:${item.call}`));
  expect(shape).toEqual(["user:What doe", "assistant:A one pi", "user:Count th", "call:python", "result:c1", "call:browse", "result:browse-q1", "assistant:", "assistant:One pixe"]);
  expect(chat.items[1]).toMatchObject({ thinking: "It is a diagram." });
  expect(chat.items[3]).toMatchObject({ id: "c1", input: '{"code":"print(1*1)"}' });
  expect(chat.items[6]).toMatchObject({ output: "Pixels\nhttps://example.test/pixels\nA pixel is small." });
  expect(chat.skipped).toEqual({ branch: 1, "hidden message": 1 });
  expect(JSON.stringify(chat.items)).not.toContain("regenerated");
  expect(JSON.stringify(chat.items)).not.toContain("hidden scaffolding");
});

test("an image is found by its asset id in the export folder, and one that is not there is missing", async () => {
  const { chats } = await readAll(chatgptReader, folder);
  const files = (chats[0]!.items[0] as { files: unknown[] }).files;
  expect(files).toEqual([
    { name: "file-abc123-diagram.png", mime: "image/png", from: { path: join(folder, "file-abc123-diagram.png") } },
    { name: "file-svg456-logo.svg", mime: "image/svg+xml", from: { path: join(folder, "file-svg456-logo.svg") } },
    { name: "file-gone999", mime: "application/octet-stream", from: { missing: "file-service://file-gone999" } },
  ]);
  expect(chats[0]!.items[7]).toMatchObject({ role: "assistant", text: "", files: [{ name: "file-abc123-diagram.png" }] });
});

test("numbered files are all read, an export without current_node ends at its newest message, and a bad conversation is one problem", async () => {
  const { chats, problems } = await readAll(chatgptReader, folder);
  expect(chats.map((chat) => chat.id)).toEqual(["conv-0001", "conv-0002", "conv-0003"]);
  const old = chats[1]!;
  expect(old.items.map((item) => (item.kind === "message" ? item.text : ""))).toEqual(["Old export: no current_node", "It ends at the newest message."]);
  expect(old.title).toBeUndefined();
  expect(problems.map((problem) => problem.problem)).toEqual(["conversation 3: it has no mapping of messages", "conversation 4: it is not an object"]);
});

test("one json file by its path reads on its own", async () => {
  const { chats } = await readAll(chatgptReader, join(folder, "conversations-001.json"));
  expect(chats.map((chat) => chat.items.length)).toEqual([1]);
});
