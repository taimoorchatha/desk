// Writes a synthetic desk-import file the size of the owner's old harness
// (1,500 chats, 494,000 items), for G434 and G436 in docs/uat/golden-path.md.
//
//   bun test/import/make-big.ts [out.jsonl] [--chats 1500] [--items 494000]
//
// Everything is made up and deterministic: the same arguments write the same
// bytes. Each chat's first message holds a word no other chat has, "needleN"
// for chat N, so a search after the import can prove the last chats were
// indexed. The text holds no secret, so the secret scanner finds nothing.
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_CHATS = 1500;
export const DEFAULT_ITEMS = 494_000;

const FIRST_CHAT_AT = Date.parse("2025-01-01T08:00:00Z");
const ITEM_GAP_MS = 20_000;
const CHAT_GAP_MS = 6 * 60 * 60 * 1000;

// Items are spread as evenly as whole numbers allow: the first chats take the remainder.
export function itemsInChat(chat: number, chats: number, items: number): number {
  const base = Math.floor(items / chats);
  const hasExtra = chat <= items % chats;
  return hasExtra ? base + 1 : base;
}

export function needleFor(chat: number): string {
  return `needle${chat}`;
}

function iso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19) + "Z";
}

// A chat repeats five items: user, assistant, call, result, assistant.
function itemLine(chat: number, i: number, at: string): object {
  const step = i % 5;
  const callId = `c${chat}-${i}`;
  const text = `Synthetic chat ${chat}, item ${i}: a line of ordinary words about retries, timeouts and logs, long enough to look like a real turn.`;
  if (step === 0) {
    const asked = i === 0 ? `${text} ${needleFor(chat)}` : text;
    return { type: "message", chat: `big-${chat}`, id: `m${i}`, role: "user", at, text: asked };
  }
  if (step === 1) {
    return { type: "message", chat: `big-${chat}`, id: `m${i}`, role: "assistant", at, model: "model-big", text, thinking: `Thinking about item ${i}.` };
  }
  if (step === 2) {
    return { type: "call", chat: `big-${chat}`, id: callId, name: "read_file", input: { path: `src/file-${i}.ts` }, at };
  }
  if (step === 3) {
    const output = `// file ${i}\nexport const value = ${i};\n`.repeat(8);
    return { type: "result", chat: `big-${chat}`, call: `c${chat}-${i - 1}`, status: "completed", output, at };
  }
  return { type: "message", chat: `big-${chat}`, id: `m${i}`, role: "assistant", at, text };
}

export function* chatLines(chat: number, chats: number, items: number): Generator<string> {
  const startMs = FIRST_CHAT_AT + (chat - 1) * CHAT_GAP_MS;
  const count = itemsInChat(chat, chats, items);
  const chatLine = {
    type: "chat",
    id: `big-${chat}`,
    title: `Synthetic chat ${chat}`,
    created_at: iso(startMs),
    updated_at: iso(startMs + count * ITEM_GAP_MS),
    model: "model-big",
  };
  yield JSON.stringify(chatLine);
  for (let i = 0; i < count; i++) yield JSON.stringify(itemLine(chat, i, iso(startMs + i * ITEM_GAP_MS)));
}

export function* bigLines(chats: number, items: number): Generator<string> {
  yield JSON.stringify({ desk_import: 1, source: "synthetic-big", exporter: "make-big 1", exported_at: "2026-12-20T00:00:00Z" });
  for (let chat = 1; chat <= chats; chat++) yield* chatLines(chat, chats, items);
}

export async function writeBig(path: string, chats: number, items: number): Promise<void> {
  const writer = Bun.file(path).writer();
  let pending = 0;
  for (const line of bigLines(chats, items)) {
    writer.write(line + "\n");
    pending += line.length;
    if (pending > 1_000_000) {
      await writer.flush();
      pending = 0;
    }
  }
  await writer.end();
}

function numberFlag(args: string[], name: string, fallback: number): number {
  const at = args.indexOf(name);
  if (at === -1) return fallback;
  const value = Number(args[at + 1]);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} needs a whole number of 1 or more`);
  return value;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const chats = numberFlag(args, "--chats", DEFAULT_CHATS);
  const items = numberFlag(args, "--items", DEFAULT_ITEMS);
  if (items < chats) throw new Error("--items must be at least --chats: every chat needs one item");
  const named = args[0]?.startsWith("--") ? undefined : args[0];
  const out = named ?? join(tmpdir(), "desk-import-big.jsonl");
  await writeBig(out, chats, items);
  console.log(`wrote ${chats} chats and ${items} items to ${out}`);
  console.log(`search for ${needleFor(chats)} after the import to find the last chat`);
}
