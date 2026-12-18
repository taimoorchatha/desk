import { expect, test } from "bun:test";
import { type Endpoint, keyMayTravel, normalizeAddress, probeEndpoint, unencryptedWarning } from "../../src/llm/endpoints.ts";

const normalized = (input: string) => (normalizeAddress(input) as { address: string }).address;

test("localhost becomes 127.0.0.1, keeping the port and path", () => {
  expect(normalized("http://localhost:11434/v1")).toBe("http://127.0.0.1:11434/v1");
  expect(normalized("http://LOCALHOST:1234/v1")).toBe("http://127.0.0.1:1234/v1");
  expect(normalized("http://localhost.:8000/v1")).toBe("http://127.0.0.1:8000/v1");
});

test("an address is written one way: no trailing slash, no default port, no shorthand", () => {
  expect(normalized("https://api.openai.com:443/v1/")).toBe("https://api.openai.com/v1");
  expect(normalized("http://127.1:8000/v1")).toBe("http://127.0.0.1:8000/v1");
  expect(normalized("http://[0:0:0:0:0:0:0:1]:8000/v1")).toBe("http://[::1]:8000/v1");
});

test("an address that could carry a secret or reach somewhere else is refused", () => {
  const refused = [
    "ftp://127.0.0.1/v1",
    "file:///etc/passwd",
    "http://user:hunter2@127.0.0.1/v1",
    "http://:hunter2@127.0.0.1/v1",
    "http://127.0.0.1/v1?key=hunter2",
    "http://127.0.0.1/v1#hunter2",
    "http://127.0.0.1\\@evil.example/v1",
    "http://127.0.0.1 /v1",
    "not a url",
    "",
  ];
  for (const input of refused) {
    const checked = normalizeAddress(input);
    expect("error" in checked).toBe(true);
    expect(JSON.stringify(checked)).not.toContain("hunter2");
  }
});

test("a key travels over https, or plain http to a literal loopback address", () => {
  const allowed = [
    "https://api.openai.com/v1",
    "https://192.168.1.50/v1",
    "http://127.0.0.1:8000/v1",
    "http://127.5.6.7:8000/v1",
    "http://[::1]:8000/v1",
    "http://localhost:8000/v1",
    "http://127.1:8000/v1",
  ];
  for (const address of allowed) expect(keyMayTravel(address)).toBe(true);
});

test("a key never goes over plain http to a name or another machine", () => {
  const refused = [
    "http://192.168.1.50:8000/v1",
    "http://gpu-box.local:8000/v1",
    "http://127.0.0.1.evil.example/v1",
    "http://localhost.evil.example/v1",
    "http://foo.localhost:8000/v1",
    "http://0.0.0.0:8000/v1",
    "http://[::ffff:127.0.0.1]:8000/v1",
    "http://127.0.0.1/v1?x=1",
    "ftp://127.0.0.1/v1",
  ];
  for (const address of refused) expect(keyMayTravel(address)).toBe(false);
});

test("only plain http to another machine gets the unencrypted warning", () => {
  expect(unencryptedWarning("http://192.168.1.50:8000/v1")).toContain("unencrypted");
  expect(unencryptedWarning("http://localhost:11434/v1")).toBeNull();
  expect(unencryptedWarning("https://192.168.1.50/v1")).toBeNull();
});

test("a key far into a server's error text is scrubbed whole, not cut in half", async () => {
  const apiKey = "sk-" + "abcdefghij".repeat(15);
  const endpoint: Endpoint = { id: "local", name: "Local", kind: "other", baseUrl: "http://127.0.0.1:8000/v1" };
  const message = `${"x".repeat(120)} Incorrect API key provided: ${apiKey}`;
  const fetchIt = async () => Response.json({ error: { message } }, { status: 401 });
  const result = await probeEndpoint(endpoint, apiKey, fetchIt, 1000);
  expect(result.error).toContain("[key]");
  for (let start = 0; start + 8 <= apiKey.length; start++) expect(result.error).not.toContain(apiKey.slice(start, start + 8));
});
