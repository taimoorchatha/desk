// The one test file that needs the real, pinned Chromium (docs/spec/browser.md,
// "Tests and CI"). It skips itself unless Chromium is installed, so it runs on
// an owner's machine and never in CI as CI stands now.
import { afterAll, expect, test } from "bun:test";
import { createSocket } from "node:dgram";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { chromiumPath } from "../../src/browser/install.ts";
import { browserPolicy, browsersFolder, defaultPolicy, sandboxAvailable, sandboxedSpawn, threadTempDir } from "../../src/sandbox/index.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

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

// The same unrouted redirect hops, through the ops that don't read the page:
// a download from a refused address is never named or saved, and what a
// refused frame logged or loaded stays out of the console and the network.
test.skipIf(!chromium)("what a refused address serves through a redirect never comes back through the other ops", async () => {
  const frame = '<script>console.log("SECRET-CONSOLE"); throw new Error("SECRET-PAGEERROR")</script><img src="/SECRET-PATH.png">';
  const refused = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      if (new URL(req.url).pathname === "/frame") return new Response(`<!doctype html>${frame}`, { headers: { "content-type": "text/html" } });
      return new Response("SECRET-BODY", { headers: { "content-disposition": 'attachment; filename="SECRET-NAME.txt"' } });
    },
  });
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/go-download") return Response.redirect(`http://127.0.0.1:${refused.port}/secret.txt`, 302);
      if (path === "/go-frame") return Response.redirect(`http://127.0.0.1:${refused.port}/frame`, 302);
      const body = path === "/framed" ? '<p>outer</p><iframe src="/go-frame"></iframe>' : '<a href="/go-download">report</a>';
      return new Response(`<!doctype html>${body}`, { headers: { "content-type": "text/html" } });
    },
  });
  const ws = join(base, "ws");
  const host = startHost();
  try {
    expect(await host.call("start", { chromium, workspace: ws, readEnvFiles: false, localPorts: [site.port] })).toMatchObject({ ok: true });
    await host.call("navigate", { url: `http://127.0.0.1:${site.port}/` });
    const snapshot = (await host.call("read", { as: "snapshot" })).result?.content ?? "";
    const link = snapshot.match(/link "report" \[ref=(\w+)\]/)?.[1];
    const replies = [await host.call("click", { ref: link! }), await host.call("navigate", { url: `http://127.0.0.1:${site.port}/go-download` })];
    for (const id of ["d1", "d2"]) replies.push(await host.call("save_download", { download: id, path: join(ws, `${id}.txt`) }));
    expect(replies.map((reply) => reply.ok)).toEqual([true, true, false, false]);
    expect(JSON.stringify(replies)).not.toContain("SECRET");
    expect(readdirSync(ws)).toEqual([]);

    await host.call("navigate", { url: `http://127.0.0.1:${site.port}/framed` });
    await Bun.sleep(1_500);
    expect((await host.call("read", { as: "text" })).result?.content).toBe("outer");
    const logs = [await host.call("console", {}), await host.call("network", {})];
    expect(JSON.stringify(logs)).not.toContain("SECRET");
    const network = (logs[1]!.result as unknown as { entries: { url: string; status: number | null; size: number | null }[] }).entries;
    const fromRefused = network.filter((entry) => entry.url.includes(`:${refused.port}/`));
    expect(fromRefused.map(({ status, size }) => ({ status, size }))).toEqual(fromRefused.map(() => ({ status: null, size: null })));
  } finally {
    host.proc.stdin.end();
    await host.proc.exited;
    site.stop(true);
    refused.stop(true);
  }
}, 60_000);

// BR4b: downloads inside the real sandbox. The host runs under the browser's
// policy with a fake home, as sessions.ts will run it, with only Chromium's
// two rules and MAC_CHROMIUM_TMPDIR. If the pinned revision cancels the
// download here, GR-B1's third rule goes to the owner (docs/spec/browser.md).
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);

// The sandbox can't read the checkout under the owner's home, so the host runs
// from a bundle in the workspace with playwright-core beside it, as BR5's dev
// mode will run it, until GR-B8 lands.
async function bundleHost(ws: string): Promise<string> {
  const folder = join(ws, "host");
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "../../src/browser/host.ts")], outdir: folder, target: "bun", external: ["playwright-core"] });
  if (!built.success) throw new Error(built.logs.join("\n"));
  cpSync(join(import.meta.dir, "../../node_modules/playwright-core"), join(folder, "node_modules", "playwright-core"), { recursive: true });
  return join(folder, "host.js");
}

async function startSandboxedHost(home: string, ws: string, temp: string, port: number) {
  const script = await bundleHost(ws);
  // Only the home is faked, so its hidden paths are the fake ones. Chromium
  // stays in the owner's real browsers folder, where chromiumPath() found it.
  const browsers = browsersFolder();
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  const policy = browserPolicy(defaultPolicy(ws, temp, false), [port]);
  process.env.HOME = savedHome;
  policy.readable.push(browsers, realpathSync(browsers));
  const env = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: temp, MAC_CHROMIUM_TMPDIR: temp };
  const child = sandboxedSpawn([process.execPath, "--no-env-file", script], policy, { cwd: ws, env, stdin: "pipe" });
  const replies = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  let nextId = 1;
  const call = async (op: string, args: object) => {
    child.stdin!.write(`${JSON.stringify({ id: nextId++, op, args })}\n`);
    const { value, done } = await replies.next();
    if (done) throw new Error("the host exited");
    return JSON.parse(value) as { ok: boolean; result?: { content?: string; downloads?: { id: string; name: string; state: string; size?: number; error?: string }[] }; error?: string };
  };
  const stop = async () => {
    child.stdin!.end();
    await new Promise((resolve) => child.once("close", resolve));
  };
  return { call, stop };
}

test.skipIf(!chromium || noSandbox)("a download finishes inside the sandbox and saves; one swapped for a link to a file the chat can't read is refused", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "desk-real-dl-")));
  const [home, ws] = [join(root, "home"), join(root, "ws")];
  for (const folder of [home, ws, join(home, ".desk")]) mkdirSync(folder);
  writeFileSync(join(ws, ".env"), "KEY=fake");
  writeFileSync(join(home, ".desk", "secret.txt"), "hidden");
  writeFileSync(join(home, "notes.txt"), "home");
  const temp = threadTempDir(`t-real-dl-${process.pid}`);
  const page = '<!doctype html><a href="/report.txt">report</a>';
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      if (new URL(req.url).pathname === "/") return new Response(page, { headers: { "content-type": "text/html" } });
      return new Response("report body", { headers: { "content-disposition": 'attachment; filename="report.txt"' } });
    },
  });
  const host = await startSandboxedHost(home, ws, temp, site.port!);
  try {
    const start = { chromium, workspace: ws, readEnvFiles: false, localPorts: [site.port] };
    expect(await host.call("start", start)).toMatchObject({ ok: true });
    await host.call("navigate", { url: `http://127.0.0.1:${site.port}/` });
    const snapshot = (await host.call("read", { as: "snapshot" })).result?.content ?? "";
    const link = snapshot.match(/link "report" \[ref=(\w+)\]/)?.[1];
    const clicked = await host.call("click", { ref: link! });
    expect(clicked.result?.downloads).toEqual([{ id: "d1", name: "report.txt", state: "finished", size: 11 }]);
    expect(await host.call("save_download", { download: "d1", path: join(ws, "downloads", "report.txt") })).toMatchObject({ ok: true });
    expect(readFileSync(join(ws, "downloads", "report.txt"), "utf8")).toBe("report body");

    const targets = [join(home, ".desk", "secret.txt"), join(ws, ".env"), join(home, "notes.txt")];
    for (const [i, target] of targets.entries()) {
      const id = `d${i + 2}`;
      const before = new Set(downloadedFiles(temp));
      const fetched = await host.call("navigate", { url: `http://127.0.0.1:${site.port}/report.txt` });
      expect(fetched.result?.downloads).toMatchObject([{ id, state: "finished" }]);
      // The file this download added, never an earlier one's.
      const added = downloadedFiles(temp).filter((path) => !before.has(path));
      expect(added).toHaveLength(1);
      const file = added[0]!;
      rmSync(file);
      symlinkSync(target, file);
      const saved = await host.call("save_download", { download: id, path: join(ws, `copy-${i}.txt`) });
      expect([target, saved.ok]).toEqual([target, false]);
      expect(existsSync(join(ws, `copy-${i}.txt`))).toBe(false);
    }
  } finally {
    await host.stop();
    site.stop(true);
    rmSync(root, { recursive: true, force: true });
    rmSync(temp, { recursive: true, force: true });
  }
}, 60_000);

// Playwright keeps downloads in TMPDIR/playwright-artifacts-*/, one file each.
function downloadedFiles(temp: string): string[] {
  const folders = readdirSync(temp).filter((name) => name.startsWith("playwright-artifacts-"));
  return folders.flatMap((folder) => readdirSync(join(temp, folder)).map((name) => join(temp, folder, name)));
}
