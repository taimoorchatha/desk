import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkSocketPath, requestLink, requestPeerCheck, requestRevokeAll, serveLinkSocket } from "../../src/http/link.ts";

// Short, because a unix socket path must fit in about 100 bytes.
const home = realpathSync(mkdtempSync(join(tmpdir(), "dk-")));
afterAll(() => rmSync(home, { recursive: true, force: true }));

test("each request gets a fresh link from a socket only the owner can open", async () => {
  const path = linkSocketPath(home);
  // What a desk that crashed leaves behind.
  writeFileSync(path, "stale");
  let made = 0;
  const server = serveLinkSocket(path, () => `link-${++made}`);
  try {
    expect(statSync(path).isSocket()).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await requestLink(path)).toBe("link-1");
    expect(await requestLink(path)).toBe("link-2");
    const other = await fetch("http://desk/link", { unix: path });
    expect(other.status).toBe(404);
    expect(made).toBe(2);
  } finally {
    server.stop(true);
  }
});

test("asking with no desk running says so", async () => {
  const missing = linkSocketPath(join(home, "none"));
  await expect(requestLink(missing)).rejects.toThrow(`no desk is running with its data in ${join(home, "none")}`);
});

test("revoke-all asks the running desk to sign every browser out, and says how many it did", async () => {
  const path = linkSocketPath(home);
  let revoked = 0;
  const server = serveLinkSocket(path, () => "link", undefined, () => ({ signedOut: 3, port: 5000 + ++revoked }));
  try {
    expect(await requestRevokeAll(path)).toEqual({ signedOut: 3, port: 5001 });
    const asGet = await fetch("http://desk/revoke-all", { unix: path });
    expect(asGet.status).toBe(404);
    expect(revoked).toBe(1);
  } finally {
    server.stop(true);
  }
});

test("revoke-all says so when the running desk is too old to know it, or no desk is running", async () => {
  const path = linkSocketPath(home);
  const older = serveLinkSocket(path, () => "link");
  try {
    await expect(requestRevokeAll(path)).rejects.toThrow("the running desk is older than this command. Restart it, then try again.");
  } finally {
    older.stop(true);
  }
  const missing = linkSocketPath(join(home, "none"));
  await expect(requestRevokeAll(missing)).rejects.toThrow(`no desk is running with its data in ${join(home, "none")}`);
});

test("the peer check's state is asked on a GET once desk knows it; a desk that can't say counts as off", async () => {
  const path = linkSocketPath(home);
  let known!: (on: boolean) => void;
  const answer = new Promise<boolean>((resolve) => (known = resolve));
  const server = serveLinkSocket(path, () => "link", undefined, undefined, () => answer);
  try {
    const asking = requestPeerCheck(path);
    known(true);
    expect(await asking).toBe(true);
    expect((await fetch("http://desk/peer-check", { method: "POST", unix: path })).status).toBe(404);
  } finally {
    server.stop(true);
  }
  const older = serveLinkSocket(path, () => "link");
  try {
    expect(await requestPeerCheck(path)).toBe(false);
  } finally {
    older.stop(true);
  }
  await expect(requestPeerCheck(linkSocketPath(join(home, "none")))).rejects.toThrow("no desk is running");
});
