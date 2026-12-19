import { expect, test } from "bun:test";
import { addressAllowed, checkUrl, classifyHost, isRefused, type UrlRules } from "../../src/browser/urls.ts";

const rules: UrlRules = {
  localPorts: [5173],
  fileRefusal: (path) => {
    if (path.endsWith(".env")) return "That is a .env file: the owner can allow reading it in permissions.json.";
    return path.startsWith("/work/") ? undefined : "Outside the workspace.";
  },
};
const ok = (raw: string) => checkUrl(raw, rules).ok;

test("every address class, in every spelling, is classified", () => {
  const cases: [string, string][] = [
    ["example.com", "public"], ["8.8.8.8", "public"], ["2606:4700::1111", "public"], ["172.32.0.1", "public"], ["100.128.0.1", "public"],
    ["localhost", "loopback"], ["localhost.", "loopback"], ["app.localhost", "loopback"], ["127.0.0.1", "loopback"], ["127.9.9.9", "loopback"],
    ["0x7f.1", "loopback"], ["2130706433", "loopback"], ["017700000001", "loopback"], ["[::1]", "loopback"], ["0:0:0:0:0:0:0:1", "loopback"],
    ["[::ffff:127.0.0.1]", "loopback"], ["::ffff:7f00:1", "loopback"], ["::127.0.0.1", "loopback"], ["64:ff9b::7f00:1", "loopback"],
    ["10.1.2.3", "private"], ["172.16.0.1", "private"], ["172.31.255.255", "private"], ["192.168.1.1", "private"], ["100.64.0.1", "private"],
    ["fc00::1", "private"], ["fd12:3456::1", "private"], ["::ffff:192.168.0.1", "private"],
    ["169.254.169.254", "link-local"], ["fe80::1", "link-local"], ["febf::1", "link-local"], ["::ffff:169.254.169.254", "link-local"],
    ["0.0.0.0", "unspecified"], ["0", "unspecified"], ["::", "unspecified"], ["[::]", "unspecified"], ["not a host", "unspecified"],
  ];
  for (const [host, expected] of cases) expect([host, classifyHost(host)]).toEqual([host, expected]);
});

test("only http, https and file URLs without credentials pass", () => {
  expect(ok("https://example.com/a?b=c#d")).toBe(true);
  expect(ok("http://example.com:8080/")).toBe(true);
  for (const bad of ["ftp://example.com", "javascript:alert(1)", "data:text/html,hi", "chrome://settings", "about:blank", "nonsense", "", "https://user:pw@example.com", "https://user@example.com"]) {
    expect([bad, ok(bad)]).toEqual([bad, false]);
  }
  expect(ok(`https://example.com/${"a".repeat(4096)}`)).toBe(false);
  expect(ok(`https://example.com/${"a".repeat(4000)}`)).toBe(true);
});

test("loopback, private and link-local URLs are refused with the owner's way out", () => {
  for (const bad of ["http://localhost/", "http://localhost./", "http://x.localhost:5174/", "http://0x7f.1/", "http://[::ffff:127.0.0.1]/", "http://10.0.0.1/", "http://169.254.169.254/latest/meta-data", "http://[fe80::1]/", "http://0.0.0.0:5173/"]) {
    const result = checkUrl(bad, rules);
    expect([bad, result.ok]).toEqual([bad, false]);
    expect(result.ok ? "" : result.reason).toContain("browser.localPorts");
  }
});

test("a loopback address is open only on a port the owner listed", () => {
  for (const good of ["http://localhost:5173/", "http://127.0.0.1:5173/x", "https://[::1]:5173/", "http://0x7f.1:5173/"]) expect([good, ok(good)]).toEqual([good, true]);
  for (const bad of ["http://localhost:5174/", "http://127.0.0.1/", "https://127.0.0.1/", "http://192.168.1.2:5173/"]) expect([bad, ok(bad)]).toEqual([bad, false]);
});

test("the address the page connected to is checked the same way", () => {
  expect(addressAllowed("example.com", "93.184.216.34", 443, rules)).toBe(true);
  expect(addressAllowed("example.com", "127.0.0.1", 443, rules)).toBe(false);
  expect(addressAllowed("localhost", "::1", 5173, rules)).toBe(true);
  expect(addressAllowed("127.0.0.1", "127.0.0.1", 5173, rules)).toBe(true);
  expect(addressAllowed("192.168.1.1", "192.168.1.1", 5173, rules)).toBe(false);
});

test("a public name that lands on a local address is refused, even on a listed port", () => {
  expect(addressAllowed("rebind.attacker.test", "127.0.0.1", 5173, rules)).toBe(false);
  expect(addressAllowed("rebind.attacker.test", "::1", 5173, rules)).toBe(false);
  expect(addressAllowed("rebind.attacker.test", "10.0.0.5", 80, rules)).toBe(false);
});

test("file: URLs must name an allowed path inside the workspace", () => {
  expect(ok("file:///work/site/index.html?x=1#top")).toBe(true);
  expect(ok("file://localhost/work/a.html")).toBe(true);
  expect(ok("file:///work/site/my%20page.html")).toBe(true);
  for (const bad of ["file:///etc/hosts", "file:///work/../etc/hosts", "file:///work/.env", "file://example.com/work/a.html", "file:///work/a%2Fb.html"]) {
    expect([bad, ok(bad)]).toEqual([bad, false]);
  }
});

test("a file: refusal says the workspace's own reason", () => {
  const result = checkUrl("file:///work/.env", rules);
  expect(result.ok ? "" : result.reason).toContain(".env file");
  const outside = checkUrl("file:///etc/hosts", rules);
  expect(outside.ok ? "" : outside.reason).toBe("Outside the workspace.");
  const remote = checkUrl("file://example.com/work/a.html", rules);
  expect(remote.ok ? "" : remote.reason).toContain("inside the workspace");
});

test("isRefused: a page, frame or blob on a refused origin is refused; about:, data: and blobs of allowed origins aren't", () => {
  const refused = ["http://10.0.0.1/", "http://127.0.0.1:9000/x", "blob:http://192.168.1.5/0f3c", "BLOB:http://localhost/1", "file:///etc/hosts"];
  const allowed = ["https://example.com/", "http://localhost:5173/", "blob:https://example.com/0f3c", "blob:null/0f3c", "about:blank", "data:text/html,x", ""];
  for (const url of refused) expect([url, isRefused(url, rules)]).toEqual([url, true]);
  for (const url of allowed) expect([url, isRefused(url, rules)]).toEqual([url, false]);
});
