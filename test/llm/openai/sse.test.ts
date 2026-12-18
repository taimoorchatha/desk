import { expect, test } from "bun:test";
import { LlmError } from "../../../src/llm/error.ts";
import { MAX_EVENT_CHARS, readSse, type SseEvent } from "../../../src/llm/openai/sse.ts";

const encoder = new TextEncoder();

function bodyOf(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function read(chunks: string[]): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  for await (const event of readSse(bodyOf(chunks))) events.push(event);
  return events;
}

const stream = 'event: response.created\ndata: {"type":"response.created"}\n\n: keep-alive\n\nevent: response.output_text.delta\ndata: {"delta":"Hel"}\n\ndata: {"delta":"lo"}\n\n';
const expected = [
  { event: "response.created", data: '{"type":"response.created"}' },
  { event: "response.output_text.delta", data: '{"delta":"Hel"}' },
  { event: undefined, data: '{"delta":"lo"}' },
];

test("events come out the same however the stream is cut into chunks", async () => {
  expect(await read([stream])).toEqual(expected);
  const byteByByte = stream.split("").map((character) => character);
  expect(await read(byteByByte)).toEqual(expected);
});

test("a multi-byte character split across chunks stays whole", async () => {
  const bytes = encoder.encode('data: {"delta":"é€"}\n\n');
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    },
  });
  const events: SseEvent[] = [];
  for await (const event of readSse(body)) events.push(event);

  expect(events).toEqual([{ event: undefined, data: '{"delta":"é€"}' }]);
});

test("CRLF and CR line ends work, including a CRLF split between chunks", async () => {
  expect(await read(["data: one\r\n\r\ndata: two\r\r"])).toEqual([
    { event: undefined, data: "one" },
    { event: undefined, data: "two" },
  ]);
  expect(await read(["data: one\r", "\n\r", "\ndata: two\n\n"])).toEqual([
    { event: undefined, data: "one" },
    { event: undefined, data: "two" },
  ]);
});

test("several data lines join with a newline, and a value keeps all but one leading space", async () => {
  expect(await read(["data: a\ndata:  b\ndata:c\n\n"])).toEqual([{ event: undefined, data: "a\n b\nc" }]);
});

test("an event the stream cut off is dropped", async () => {
  expect(await read(['data: {"a":1}\n\ndata: {"b":'])).toEqual([{ event: undefined, data: '{"a":1}' }]);
});

test("an event over the cap is a plain error that isn't retried", async () => {
  const huge = `data: ${"x".repeat(MAX_EVENT_CHARS + 1)}\n\n`;
  const error = await read([huge]).catch((err) => err);

  expect(error).toBeInstanceOf(LlmError);
  expect(error.retryable).toBe(false);
  expect(error.message).toContain("larger than 8 MB");
});
