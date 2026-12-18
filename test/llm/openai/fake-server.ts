// A Responses server on 127.0.0.1 that replays recorded event streams and
// logs what it receives: whether an Authorization header came, never its value.
// Run `bun test/llm/openai/fake-server.ts` to serve the recordings in turn, for
// the golden paths that add it as an Other provider (providers.md, G306 to G309).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type FakeReply = { status?: number; headers?: Record<string, string>; body: string };
export type Received = { path: string; hasAuthorization: boolean; body: any };

const recordings = join(import.meta.dir, "recorded");
export const recorded = (name: string): FakeReply => ({ body: readFileSync(join(recordings, `${name}.sse`), "utf8") });

// The output of a recording's final response: what a chat's reply must be stored as.
export function recordedOutput(name: string): unknown[] {
  const completed = recorded(name).body.split("event: response.completed\ndata: ")[1]!.split("\n")[0]!;
  return JSON.parse(completed).response.output;
}

export function startFakeServer(replies: FakeReply[], port = 0) {
  const received: Received[] = [];
  const listed: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method === "GET") return listed.push(path), Response.json({ data: [{ id: "fake-model" }] });
      received.push({ path, hasAuthorization: req.headers.has("authorization"), body: await req.json() });
      const reply = replies[(received.length - 1) % replies.length]!;
      const isStream = reply.body.startsWith("event:") || reply.body === "";
      const type = isStream ? "text/event-stream" : "application/json";
      return new Response(reply.body, { status: reply.status ?? 200, headers: { "content-type": type, ...reply.headers } });
    },
  });
  return { baseUrl: `http://127.0.0.1:${server.port}/v1`, received, listed, stop: () => server.stop(true) };
}

if (import.meta.main) {
  const names = readdirSync(recordings).filter((file) => file.endsWith(".sse")).sort();
  const fake = startFakeServer(names.map((file) => recorded(file.replace(".sse", ""))), Number(process.argv[2] ?? 0));
  console.log(`fake Responses server at ${fake.baseUrl}, replaying ${names.join(", ")} in turn`);
  setInterval(() => {
    const last = fake.received.at(-1);
    if (last) console.log(`request ${fake.received.length}: authorization header ${last.hasAuthorization ? "came" : "did not come"}`);
  }, 5000).unref();
}
