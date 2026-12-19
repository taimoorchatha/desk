// The three import pieces together: a reader's chat, scrubbed, becomes events
// the store takes. Catches drift between form.ts's ImportedChat and events.ts's
// ChatToImport, which are written as separate types.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { createdEvent, importHash, messageEvents } from "../../src/import/events.ts";
import type { ImportedChat } from "../../src/import/form.ts";
import { deskImportReader } from "../../src/import/readers/desk-import.ts";
import { scanSecrets } from "../../src/import/secrets.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations, threadEvents } from "../../src/store/events.ts";

const fixture = join(import.meta.dir, "fixtures", "desk-import", "work-harness.jsonl");
const KEY = "sk-" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5";

test("a desk-import chat, with a key in it, is stored scrubbed and hashed after the scrub", async () => {
  const chats: ImportedChat[] = [];
  for await (const found of deskImportReader.read(fixture, {})) if (!("problem" in found)) chats.push(found);
  const chat = chats[0]!;
  const first = chat.items[0]!;
  if (first.kind !== "message") throw new Error("the fixture starts with a message");
  const items = [{ ...first, text: `${first.text} ${KEY}` }, ...chat.items.slice(1)];
  // The worker swaps a reader's files for what files.ts copied; this chat has none.
  const scrubbed = items.map((item) => (item.kind === "message" ? { ...item, text: scanSecrets(item.text, "replace").text, files: undefined } : item));

  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const clock = createClock();
  const events = [createdEvent({ ...chat, items: scrubbed }, "r1", "b1"), ...messageEvents({ ...chat, items: scrubbed }, "r1")];
  for (const event of events) appendEvent(db, "node-a", clock, event);

  const stored = threadEvents(db, "r1");
  expect(stored.map((event) => event.type)).toEqual(["thread.created", ...scrubbed.map(() => "import.message"), "import.complete"]);
  expect(JSON.stringify(stored)).not.toContain(KEY);
  expect(stored.at(-1)!.data).toMatchObject({ messages: scrubbed.length, hash: importHash(scrubbed) });
});
