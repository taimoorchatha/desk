// Reads server-sent events from a fetch body: the parts of a stream desk uses
// (`event:` and `data:` lines, a blank line ending each event) and nothing else.
import { LlmError } from "../error.ts";

export type SseEvent = { event: string | undefined; data: string };

// One event larger than this is a server gone wrong, not a reply: an event
// carries a delta or one finished item.
export const MAX_EVENT_CHARS = 8 * 1024 * 1024;

// A lone "\r" at the end of a chunk may be half of "\r\n", so it waits for the next chunk.
const LINE_END = /\r\n|\n|\r(?!$)/;

function tooLarge(): LlmError {
  return new LlmError("The server sent an event larger than 8 MB, so desk stopped reading it.", { retryable: false });
}

// An event cut off by the end of the stream is dropped, as the standard says:
// the caller sees a stream that ended without its last event.
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  let event: string | undefined;
  let dataLines: string[] = [];
  let dataChars = 0;

  function* lineEvents(line: string): Generator<SseEvent> {
    if (line === "") {
      if (dataLines.length > 0) yield { event, data: dataLines.join("\n") };
      event = undefined;
      dataLines = [];
      dataChars = 0;
      return;
    }
    const isComment = line.startsWith(":");
    if (isComment) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const rest = colon === -1 ? "" : line.slice(colon + 1);
    const value = rest.startsWith(" ") ? rest.slice(1) : rest;
    if (field === "event") event = value;
    if (field !== "data") return;
    dataChars += value.length;
    if (dataChars > MAX_EVENT_CHARS) throw tooLarge();
    dataLines.push(value);
  }

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let match = LINE_END.exec(buffer); match; match = LINE_END.exec(buffer)) {
      const line = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      yield* lineEvents(line);
    }
    if (buffer.length > MAX_EVENT_CHARS) throw tooLarge();
  }
  // The "\r" that waited for a "\n" that never came was a line end.
  if (buffer.endsWith("\r")) yield* lineEvents(buffer.slice(0, -1));
}

// The first `maxChars` of a body, and whether more was cut off. The rest is
// never read: cancelling stops the server's send, so an endless body costs nothing.
export async function readTextUpTo(body: ReadableStream<Uint8Array> | null, maxChars: number): Promise<{ text: string; isCut: boolean }> {
  if (!body) return { text: "", isCut: false };
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (text.length <= maxChars) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return { text: text.slice(0, maxChars), isCut: text.length > maxChars };
}
