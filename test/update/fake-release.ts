// A fake GitHub for `desk update`: the releases API and the downloads, on
// 127.0.0.1, reached through DESK_UPDATE_FAKE with DESK_DEV=1.
import { createHash } from "node:crypto";

export type FakeRelease = { tag: string | null; files: Record<string, string>; asked: string[]; url: string; env: Record<string, string>; stop: () => void };

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

// The release's SHASUMS256.txt lists each binary as it is, unless a test gives sums.
export function fakeRelease(tag: string | null, binaries: Record<string, string>, sums?: string): FakeRelease {
  const listed = Object.entries(binaries).map(([name, body]) => `${sha256(body)}  ${name}`);
  const files = { ...binaries, "SHASUMS256.txt": sums ?? `${listed.join("\n")}\n` };
  const asked: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      asked.push(path);
      if (path === "/repos/taimoorchatha/desk/releases/latest") {
        return fake.tag === null ? new Response("Not Found", { status: 404 }) : Response.json({ tag_name: fake.tag });
      }
      const prefix = `/taimoorchatha/desk/releases/download/${fake.tag}/`;
      const name = path.startsWith(prefix) ? path.slice(prefix.length) : "";
      const body = fake.files[name];
      return body === undefined ? new Response("Not Found", { status: 404 }) : new Response(body);
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  const fake: FakeRelease = { tag, files, asked, url, env: { DESK_DEV: "1", DESK_UPDATE_FAKE: url }, stop: () => server.stop(true) };
  return fake;
}
