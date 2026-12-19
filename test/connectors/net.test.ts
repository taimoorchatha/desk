import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectorFetch, isLoopbackAddress, isPublicAddress, type NetOptions, NetRefused } from "../../src/connectors/net.ts";

const REFUSED = [
  // IPv4: this network, private, shared (Tailscale), loopback, link-local (cloud metadata).
  "0.0.0.0", "0.1.2.3", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.255", "127.0.0.1", "127.8.9.1",
  "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1",
  // IPv4: protocol assignments, documentation, 6to4 relay, benchmarking, multicast, reserved, broadcast.
  "192.0.0.8", "192.0.2.1", "192.88.99.1", "198.18.0.1", "198.19.255.255", "198.51.100.7", "203.0.113.9",
  "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255",
  // IPv6: unspecified, loopback, unique local, link-local (with and without a zone), site-local, multicast.
  "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "fe80::1%lo0", "fec0::1", "ff02::1",
  // IPv6: discard, IETF, Teredo, documentation, 6to4, IPv4-compatible.
  "100::1", "2001::1", "2001:1ff::1", "2001:db8::1", "3fff::1", "3fff:fff:ffff::1", "2002:c000:0204::1", "::7f00:1",
  // IPv4-mapped and NAT64 forms of refused addresses, in both spellings.
  "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "::ffff:10.0.0.1", "::ffff:a9fe:a9fe", "64:ff9b::10.0.0.1", "64:ff9b::7f00:1",
  // Not addresses at all.
  "", "example.com", "1.2.3", "1.2.3.4.5", "[::1]",
];

const ALLOWED = [
  "1.1.1.1", "8.8.8.8", "93.184.216.34", "100.63.255.255", "100.128.0.1", "172.15.255.255", "172.32.0.1",
  "192.0.1.1", "192.169.0.1", "198.17.255.255", "198.20.0.1", "223.255.255.255", "126.255.255.255", "11.0.0.1",
  "2606:4700:4700::1111", "2a00:1450:4001:80b::200e", "2001:200::1", "2001:4860:4860::8888", "3fff:ffff::1",
  "::ffff:8.8.8.8", "::ffff:808:808", "64:ff9b::8.8.8.8",
];

test("every refused range is refused, in each form", () => {
  const wronglyPublic = REFUSED.filter(isPublicAddress);
  expect(wronglyPublic).toEqual([]);
});

test("public addresses pass, including the edges of each refused range", () => {
  const wronglyRefused = ALLOWED.filter((ip) => !isPublicAddress(ip));
  expect(wronglyRefused).toEqual([]);
});

test("only 127/8 and ::1, plain or mapped, count as this machine", () => {
  const loopback = ["127.0.0.1", "127.1.2.3", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "::ffff:7f00:2"];
  const notLoopback = ["10.0.0.1", "0.0.0.0", "::", "::2", "1::1", "::ffff:10.0.0.1", "fe80::1", "128.0.0.1"];
  expect(loopback.filter((ip) => !isLoopbackAddress(ip))).toEqual([]);
  expect(notLoopback.filter(isLoopbackAddress)).toEqual([]);
});

const NAMES: Record<string, string[]> = {
  "example.com": ["93.184.216.34"],
  "other.example": ["1.1.1.1"],
  "internal.example": ["10.0.0.1"],
  "mixed.example": ["93.184.216.34", "127.0.0.1"],
  localhost: ["127.0.0.1", "::1"],
};

// A fake network: names resolve from NAMES, and every request that leaves is recorded.
function fakeNet(answer: (url: URL) => Response, overrides: Partial<NetOptions> = {}) {
  const sent: { url: string; init: BunFetchRequestInit }[] = [];
  const opts: NetOptions = {
    localAddress: false,
    deskPort: 4199,
    resolve: async (host) => NAMES[host] ?? [],
    fetch: async (url, init) => {
      sent.push({ url, init });
      return answer(new URL(url));
    },
    ...overrides,
  };
  return { sent, opts };
}

const ok = () => new Response("ok");

test("a request goes to the checked address, with the name as Host and TLS server name", async () => {
  const { sent, opts } = fakeNet(ok);
  const res = await connectorFetch("https://example.com/mcp?x=1", { method: "POST", headers: { authorization: "Bearer t" } }, opts);
  expect(await res.text()).toBe("ok");
  expect(sent.map((s) => s.url)).toEqual(["https://93.184.216.34/mcp?x=1"]);
  const init = sent[0]!.init;
  expect(new Headers(init.headers).get("host")).toBe("example.com");
  expect(new Headers(init.headers).get("authorization")).toBe("Bearer t");
  expect(init.tls).toEqual({ serverName: "example.com" });
  expect(init.redirect).toBe("manual");
  expect("proxy" in init).toBe(false);
});

test("non-public, plain http and odd addresses are refused before any request leaves", async () => {
  const { sent, opts } = fakeNet(ok);
  const refused = ["https://127.0.0.1/mcp", "https://[::1]/", "http://169.254.169.254/", "https://internal.example/", "https://mixed.example/", "https://localhost/", "http://example.com/", "ftp://example.com/", "https://u:p@example.com/"];
  for (const url of refused) await expect(connectorFetch(url, {}, opts)).rejects.toBeInstanceOf(NetRefused);
  await expect(connectorFetch("https://nowhere.example/", {}, opts)).rejects.toThrow("desk couldn't find nowhere.example.");
  expect(sent).toEqual([]);
});

test("the owner's switch allows local addresses, never desk's own port, and skips the proxy", async () => {
  const { sent, opts } = fakeNet(ok, { localAddress: true });
  await connectorFetch("https://internal.example:8443/mcp", {}, opts);
  await connectorFetch("http://127.0.0.1:9999/mcp", {}, opts);
  expect(sent.map((s) => [s.url, s.init.proxy])).toEqual([["https://10.0.0.1:8443/mcp", false], ["http://127.0.0.1:9999/mcp", false]]);
  await expect(connectorFetch("http://127.0.0.1:4199/api/status", {}, opts)).rejects.toThrow("desk's own address");
  await expect(connectorFetch("https://[::1]:4199/", {}, opts)).rejects.toThrow("desk's own address");
  await expect(connectorFetch("http://internal.example/", {}, opts)).rejects.toThrow("must start with https://");
  expect(sent).toHaveLength(2);
});

// On a Mac with no IPv6 route, a dual-stack name's IPv6 address fails at connect.
test("a name with several addresses connects to the next one, IPv4 first, only after a connect error", async () => {
  const unreachable = Object.assign(new Error("EHOSTUNREACH"), { code: "EHOSTUNREACH" });
  const failIpv6: NetOptions["fetch"] = async (url) => {
    if (url.includes("[")) throw unreachable;
    return url.includes("208.103.161.2") ? ok() : Promise.reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
  };
  const dual = fakeNet(ok, { resolve: async () => ["2602:f79a::1", "1.1.1.1", "208.103.161.2"], fetch: failIpv6 });
  expect(await (await connectorFetch("https://mcp.notion.com/mcp", {}, dual.opts)).text()).toBe("ok");
  const tried: string[] = [];
  const tlsFails: NetOptions["fetch"] = async (url) => {
    tried.push(url);
    throw new Error("ERR_TLS_CERT_ALTNAME_INVALID");
  };
  const tls = fakeNet(ok, { resolve: async () => ["2602:f79a::1", "1.1.1.1"], fetch: tlsFails });
  await expect(connectorFetch("https://mcp.notion.com/mcp", {}, tls.opts)).rejects.toThrow("ERR_TLS_CERT_ALTNAME_INVALID");
  expect(tried).toEqual(["https://1.1.1.1/mcp"]);
});

// macOS resolves localhost to ::1, lo0's zoned link-local address and 127.0.0.1.
test("a zoned address is dropped, so http://localhost works with the switch on", async () => {
  const macLocalhost = async () => ["::1", "fe80::1%1", "127.0.0.1"];
  const { sent, opts } = fakeNet(ok, { localAddress: true, resolve: macLocalhost });
  expect((await connectorFetch("http://localhost:3000/mcp", {}, opts)).status).toBe(200);
  expect(sent.map((s) => s.url)).toEqual(["http://127.0.0.1:3000/mcp"]);
  const longForm = fakeNet(ok, { localAddress: true, resolve: async () => ["0:0:0:0:0:0:0:1"] });
  await connectorFetch("http://localhost:3000/mcp", {}, longForm.opts);
  expect(longForm.sent.map((s) => s.url)).toEqual(["http://[::1]:3000/mcp"]);
  const onlyZoned = fakeNet(ok, { localAddress: true, resolve: async () => ["fe80::1%1"] });
  await expect(connectorFetch("https://lan.example/", {}, onlyZoned.opts)).rejects.toThrow("desk couldn't find lan.example.");
  expect(onlyZoned.sent).toEqual([]);
});

const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

test("a GET follows at most 3 redirects, each checked, and a token stays on its origin", async () => {
  const hops: Record<string, string> = { "/a": "/b", "/b": "https://other.example/c", "/c": "/d" };
  const { sent, opts } = fakeNet((url) => (hops[url.pathname] ? redirect(hops[url.pathname]!) : ok()));
  await connectorFetch("https://example.com/a", { headers: { authorization: "Bearer t" } }, opts);
  const seen = sent.map((s) => [s.url, new Headers(s.init.headers).get("authorization")]);
  expect(seen).toEqual([["https://93.184.216.34/a", "Bearer t"], ["https://93.184.216.34/b", "Bearer t"], ["https://1.1.1.1/c", null], ["https://1.1.1.1/d", null]]);
  const loop = fakeNet(() => redirect("/again"));
  await expect(connectorFetch("https://example.com/", {}, loop.opts)).rejects.toThrow("more than 3 redirects");
  expect(loop.sent).toHaveLength(4);
});

test("a redirect to a refused address or to plain http is refused; another method gets it back", async () => {
  const inside = fakeNet(() => redirect("https://internal.example/"));
  await expect(connectorFetch("https://example.com/", {}, inside.opts)).rejects.toThrow("private network");
  const down = fakeNet(() => redirect("http://127.0.0.1:9999/"), { localAddress: true });
  await expect(connectorFetch("https://example.com/", {}, down.opts)).rejects.toThrow("from https to http");
  const post = fakeNet(() => redirect("https://other.example/"));
  const res = await connectorFetch("https://example.com/token", { method: "POST", body: "code=1" }, post.opts);
  expect(res.status).toBe(302);
  expect(inside.sent.length + down.sent.length + post.sent.length).toBe(3);
});

test("an answer over the size limit is refused, declared or streamed", async () => {
  const declared = fakeNet(() => new Response("x".repeat(20), { headers: { "content-length": "20" } }), { maxBytes: 10 });
  await expect(connectorFetch("https://example.com/", {}, declared.opts)).rejects.toThrow("is over");
  const chunks = new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(6)) });
  const streamed = fakeNet(() => new Response(chunks), { maxBytes: 10 });
  const res = await connectorFetch("https://example.com/", {}, streamed.opts);
  await expect(res.arrayBuffer()).rejects.toBeInstanceOf(NetRefused);
});

test("a request that takes too long is aborted", async () => {
  const slow: NetOptions["fetch"] = (_url, init) => new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
  const { opts } = fakeNet(ok, { fetch: slow, timeoutMs: 30 });
  await expect(connectorFetch("https://example.com/", {}, opts)).rejects.toThrow();
});

test("the timeout and the caller's abort cover looking up the name", async () => {
  const never = () => new Promise<string[]>(() => {});
  const settles = (promise: Promise<unknown>) => promise.then(() => "answered", () => "rejected");
  const pending = Bun.sleep(1000).then(() => "pending");
  const timed = fakeNet(ok, { resolve: never, timeoutMs: 30 });
  const stopped = fakeNet(ok, { resolve: never });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 30);
  const done = [settles(connectorFetch("https://example.com/", {}, timed.opts)), settles(connectorFetch("https://example.com/", { signal: stop.signal }, stopped.opts))];
  expect(await Promise.all(done.map((one) => Promise.race([one, pending])))).toEqual(["rejected", "rejected"]);
  const already = fakeNet(ok, { resolve: never });
  await expect(connectorFetch("https://example.com/", { signal: AbortSignal.abort() }, already.opts)).rejects.toThrow();
  expect(timed.sent.length + stopped.sent.length + already.sent.length).toBe(0);
});

// A certificate for a name that no real resolver answers, made with openssl at run time.
function makeCertificate(): { cert: string; key: string } | null {
  if (!Bun.which("openssl")) return null;
  const dir = mkdtempSync(join(tmpdir(), "desk-net-cert-"));
  const args = ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=rebound.test", "-addext", "subjectAltName=DNS:rebound.test"];
  const made = Bun.spawnSync(["openssl", ...args, "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stderr: "ignore" });
  const files = made.exitCode === 0 ? { cert: readFileSync(join(dir, "cert.pem"), "utf8"), key: readFileSync(join(dir, "key.pem"), "utf8") } : null;
  rmSync(dir, { recursive: true, force: true });
  return files;
}

const certificate = makeCertificate();

// Bun's own fetch, not a fake: it reaches the address desk checked, and verifies
// the certificate against the name, so a resolver that answers differently a
// moment later is never asked.
test.skipIf(certificate === null)("Bun's fetch connects to the checked address and verifies the name", async () => {
  const { cert, key } = certificate!;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { cert, key }, fetch: (req) => new Response(`${req.headers.get("host")} ${new URL(req.url).pathname}`) });
  try {
    let asked = 0;
    const resolve = async () => (++asked === 1 ? ["127.0.0.1"] : ["93.184.216.34"]);
    const opts: NetOptions = { localAddress: true, deskPort: 4199, resolve, fetch: (url, init) => fetch(url, { ...init, tls: { ...init.tls, ca: cert } }) };
    const res = await connectorFetch(`https://rebound.test:${server.port}/mcp`, {}, opts);
    expect(await res.text()).toBe(`rebound.test:${server.port} /mcp`);
    expect(asked).toBe(1);
    const wrongName = connectorFetch(`https://127.0.0.1:${server.port}/mcp`, {}, opts);
    await expect(wrongName).rejects.toThrow("ERR_TLS_CERT_ALTNAME_INVALID");
  } finally {
    server.stop(true);
  }
});
