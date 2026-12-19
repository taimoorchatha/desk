// The one test file that needs the real, pinned Chromium (docs/spec/browser.md,
// "Tests and CI"). It skips itself unless Chromium is installed, so it runs on
// an owner's machine and never in CI as CI stands now.
import { afterAll, expect, test } from "bun:test";
import { createSocket } from "node:dgram";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromiumPath } from "../../src/browser/install.ts";

const chromium = chromiumPath();
const base = realpathSync(mkdtempSync(join(tmpdir(), "desk-real-")));
for (const folder of ["home", "ws", "tmp"]) mkdirSync(join(base, folder));
afterAll(() => rmSync(base, { recursive: true, force: true }));

// Runs `desk browser-host` and speaks its protocol, one request at a time.
function startHost() {
  const main = join(import.meta.dir, "../../src/main.ts");
  const env = { PATH: process.env.PATH ?? "", HOME: join(base, "home"), TMPDIR: join(base, "tmp") };
  const proc = Bun.spawn([process.execPath, "--no-env-file", main, "browser-host"], { env, cwd: base, stdin: "pipe", stdout: "pipe" });
  const reader = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  let nextId = 1;
  const call = async (op: string, args: object): Promise<{ ok: boolean; result?: { content?: string }; error?: string }> => {
    proc.stdin.write(`${JSON.stringify({ id: nextId++, op, args })}\n`);
    while (!buffered.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("the host exited");
      buffered += value;
    }
    const line = buffered.slice(0, buffered.indexOf("\n"));
    buffered = buffered.slice(line.length + 1);
    return JSON.parse(line);
  };
  return { proc, call };
}

// Tries every way out of the page to the refused TCP and UDP ports, and
// writes what happened into the page's #out, the frame's through the page.
function probeScript(tcp: number, udp: number): string {
  return `
const where = location.pathname === "/" ? "page" : "frame";
const show = (line) => document.getElementById("out").append(line + "\\n");
const out = where === "page" ? show : (line) => parent.postMessage(line, "*");
if (where === "page") addEventListener("message", (event) => show(event.data));
fetch("http://127.0.0.1:${tcp}/f").then(() => out(where + " fetch reached"), () => out(where + " fetch refused"));
new Image().src = "http://127.0.0.1:${tcp}/i";
const ws = new WebSocket("ws://127.0.0.1:${tcp}/w");
ws.onclose = (event) => out(where + " ws closed " + event.code);
const ice = { iceServers: [{ urls: "stun:127.0.0.1:${udp}" }, { urls: "turn:127.0.0.1:${tcp}?transport=tcp", username: "u", credential: "c" }] };
try { const pc = new RTCPeerConnection(ice); pc.createDataChannel("x"); pc.createOffer().then((o) => pc.setLocalDescription(o)); out(where + " rtc made"); } catch { out(where + " rtc threw"); }
try { new WebTransport("https://127.0.0.1:${udp}/"); out(where + " webtransport made"); } catch { out(where + " webtransport threw"); }
if (where === "page") {
  const fresh = document.createElement("iframe");
  document.body.append(fresh);
  try { new fresh.contentWindow.RTCPeerConnection(ice); out("fresh rtc made"); } catch { out("fresh rtc threw"); }
}`;
}

test.skipIf(!chromium)("outside the sandbox, only desk's checks stand between a page and refused addresses, and they hold", async () => {
  const tcpSeen: string[] = [];
  const tcp = createServer((socket) => (tcpSeen.push("connection"), socket.destroy()));
  await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
  const tcpPort = (tcp.address() as { port: number }).port;
  const udpSeen: string[] = [];
  const udp = createSocket("udp4", () => udpSeen.push("packet"));
  await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", resolve));
  const udpPort = udp.address().port;

  const script = probeScript(tcpPort, udpPort);
  const html = (body: string) => new Response(`<!doctype html><pre id="out"></pre>${body}<script>${script}</script>`, { headers: { "content-type": "text/html" } });
  const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => (new URL(req.url).pathname === "/" ? html('<iframe src="/frame"></iframe>') : html("")) });
  const host = startHost();
  try {
    const start = { chromium, workspace: join(base, "ws"), readEnvFiles: false, localPorts: [site.port] };
    expect(await host.call("start", start)).toMatchObject({ ok: true });
    expect(await host.call("navigate", { url: `http://127.0.0.1:${site.port}/` })).toMatchObject({ ok: true });
    // Let the WebSocket close and any stray packet arrive before reading.
    await Bun.sleep(2_000);
    const lines = (await host.call("read", { as: "text" })).result?.content?.split("\n");
    for (const where of ["page", "frame"]) {
      expect(lines).toContain(`${where} fetch refused`);
      expect(lines).toContain(`${where} ws closed 1008`);
      expect(lines).toContain(`${where} rtc threw`);
      expect(lines).toContain(`${where} webtransport threw`);
    }
    expect(lines).toContain("fresh rtc threw");
    expect({ tcpSeen, udpSeen }).toEqual({ tcpSeen: [], udpSeen: [] });
  } finally {
    host.proc.stdin.end();
    await host.proc.exited;
    site.stop(true);
    tcp.close();
    udp.close();
  }
}, 60_000);

// Playwright routes only a redirect's first URL, and a prefetched page loads
// without the route, so these requests reach the refused port (open question
// 9). What must hold is that nothing it serves comes back in a read.
test.skipIf(!chromium)("a refused page reached by a redirect or a prefetch never comes back in a read", async () => {
  const refused = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("<!doctype html><title>SECRET</title><p>SECRET</p>", { headers: { "content-type": "text/html" } }) });
  const secret = `http://127.0.0.1:${refused.port}/secret`;
  const prefetch = JSON.stringify({ prefetch: [{ source: "list", urls: [secret] }] });
  const pages: Record<string, string> = {
    "/frame": '<p>outer</p><iframe src="/to-secret"></iframe>',
    "/script": '<script>location = "/to-secret"</script>',
    "/prefetch": `<script type="speculationrules">${prefetch}</script><script>setTimeout(() => (location = "${secret}"), 1000)</script>`,
  };
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/to-secret") return Response.redirect(secret, 302);
      return new Response(`<!doctype html>${pages[path] ?? ""}`, { headers: { "content-type": "text/html" } });
    },
  });
  const host = startHost();
  try {
    expect(await host.call("start", { chromium, workspace: join(base, "ws"), readEnvFiles: false, localPorts: [site.port] })).toMatchObject({ ok: true });
    for (const path of Object.keys(pages)) {
      const replies = [await host.call("navigate", { url: `http://127.0.0.1:${site.port}${path}` })];
      await Bun.sleep(2_500);
      replies.push(await host.call("read", { as: "text" }), await host.call("read", { as: "snapshot" }), await host.call("screenshot", {}));
      const shown = `${path} ${JSON.stringify(replies)}`;
      expect(shown).not.toContain("SECRET");
      expect(shown).not.toContain(`:${refused.port}`);
    }
  } finally {
    host.proc.stdin.end();
    await host.proc.exited;
    site.stop(true);
    refused.stop(true);
  }
}, 60_000);
