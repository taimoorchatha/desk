import { expect, test } from "bun:test";
import { isLoopbackAddress, isPublicAddress } from "../../src/connectors/net.ts";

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
