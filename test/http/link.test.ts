import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkSocketPath, requestLink, serveLinkSocket } from "../../src/http/link.ts";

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
