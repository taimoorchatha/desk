// The real desk, started as the owner would: metrics.db opens, the page's
// numbers are taken, and a tab is told how the machine is doing.
import { afterAll, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ServerFrame } from "../../src/types.ts";
import { freePort, signIn, startDesk, tempHome } from "../cli/run.ts";

const { base, env } = tempHome();
afterAll(() => rmSync(base, { recursive: true, force: true }));

test("desk opens metrics.db, takes the page's numbers, and sends a tab the pool state", async () => {
  const port = freePort();
  const { proc, setupUrl } = await startDesk(["--port", String(port)], env);
  try {
    const browser = await signIn(setupUrl);
    // The guard checks the Origin, which a browser sets itself
    const headers = { ...browser, origin: `http://127.0.0.1:${port}` };
    const posted = await fetch(`http://127.0.0.1:${port}/api/metrics/page`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ inputDelay: [20, 40], longTasks: [] }),
    });
    expect(posted.status).toBe(200);
    expect(existsSync(join(env.DESK_HOME!, "metrics.db"))).toBe(true);

    const frames: ServerFrame[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers } as unknown as string[]);
    ws.onmessage = (message) => frames.push(JSON.parse(String(message.data)));
    await new Promise((resolve) => (ws.onopen = resolve));
    ws.send(JSON.stringify({ type: "hello", after: 0 }));
    for (let i = 0; i < 100 && !frames.some((frame) => frame.type === "pool.state"); i++) await Bun.sleep(50);
    ws.close();
    expect(frames.find((frame) => frame.type === "pool.state")).toMatchObject({ strain: expect.stringMatching(/calm|busy|strained/), commands: 0 });
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 30_000);
