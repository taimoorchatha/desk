import { expect, test } from "bun:test";
import { machineName, parseDest } from "../../src/machines/dest.ts";

test("a host, or a user and a host, is accepted", () => {
  expect(parseDest("box")).toEqual({ text: "box", host: "box" });
  expect(parseDest("alice@box.example.com")).toEqual({ text: "alice@box.example.com", host: "box.example.com", user: "alice" });
  expect(parseDest("_ci.bot-1@10.0.0.5").user).toBe("_ci.bot-1");
});

test("options, shell characters, ports and IPv6 are refused", () => {
  const refused = ["-oProxyCommand=x", "a;b", "a b", "a%h", "host:22", "[::1]", "a".repeat(300), "@box", "", "a@b@c", "a'b", "box\n"];
  for (const text of refused) expect(() => parseDest(text)).toThrow("Host block in ~/.ssh/config");
});

test("a user name longer than 32 characters is refused", () => {
  expect(() => parseDest(`${"u".repeat(33)}@box`)).toThrow();
  expect(parseDest(`${"u".repeat(32)}@box`).user).toHaveLength(32);
});

test("a machine name is short, lower case and unique", () => {
  expect(machineName("Box", [])).toBe("box");
  expect(machineName("box.example.com", [])).toBe("box-example-com");
  expect(machineName("box", ["box"])).toBe("box-2");
  expect(machineName("box", ["box", "box-2"])).toBe("box-3");
});

test("a long host is cut to 24 characters, the suffix included", () => {
  const host = "a-very-long-host-name.example.com";
  const first = machineName(host, []);
  expect(first).toMatch(/^[a-z0-9-]{24}$/);
  const second = machineName(host, [first]);
  expect(second).toMatch(/^[a-z0-9-]{22}-2$/);
});
