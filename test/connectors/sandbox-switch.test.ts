// A local server keeps the sandbox it started in (or its lack), and calls
// reuse it, so the sandbox's switch changing either way must start a new one
// on the next call (SBXSWITCH). The fake counts the calls it got, so a count
// back at one means a new process.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { createConnectors } from "../../src/connectors/index.ts";
import { createClock } from "../../src/node/clock.ts";
import { sandboxAvailable } from "../../src/sandbox/index.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { appendEvent, coreMigrations } from "../../src/store/events.ts";
import type { EventData, ToolCtx } from "../../src/types.ts";
import { skipWithoutSandbox } from "../sandbox/required.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "desk-connectors-switch-")));
const id = `s${process.pid}`;
const saved = { HOME: process.env.HOME, home: config.home, unsandboxed: config.unsandboxed };
const noSandbox = skipWithoutSandbox(sandboxAvailable() !== undefined);
afterAll(() => {
  process.env.HOME = saved.HOME;
  Object.assign(config, { home: saved.home, unsandboxed: saved.unsandboxed });
  rmSync(home, { recursive: true, force: true });
  rmSync(join(realpathSync(tmpdir()), `desk-connector-${id}`), { recursive: true, force: true });
});

test.skipIf(noSandbox)("a call after the switch changes either way starts a new local server; one with no change reuses it", async () => {
  // A fake HOME, so the program's folder isn't inside home (local.ts refuses that).
  process.env.HOME = join(home, "fake-home");
  mkdirSync(process.env.HOME);
  Object.assign(config, { home, unsandboxed: false });
  const settingsFile = join(home, "settings.json");
  const command = [process.execPath, join(import.meta.dir, "fake-mcp.ts"), "--stdio"];
  writeFileSync(settingsFile, JSON.stringify({ connectors: { servers: [{ id, name: "Notes", kind: "local", command }] } }));
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  const manager = createConnectors({ db, settingsFile, deskPort: 1, limits: { connectMs: 10_000, callMs: 10_000 } });
  try {
    await manager.refresh(id);
    const forChat = manager.forNewChat();
    const thread = Bun.randomUUIDv7();
    const tools = forChat.tools.map((def) => ({ name: def.name, description: def.description, input_schema: def.inputSchema as { type: "object" } }));
    const created = { ...forChat.pinned, title: "T", model: "m", effort: "medium", system: "s", tools } as EventData["thread.created"];
    appendEvent(db, "node-a", createClock(), { thread, type: "thread.created", data: created });
    const received = manager.forPinned(created).find((def) => def.name === `${id}__received`)!;
    const ctx = { thread, signal: new AbortController().signal } as ToolCtx;
    const callsSeen = async () => {
      const result = await received.run({}, ctx);
      // The output is desk's one-line "External content" notice, then the fake's JSON.
      const json = String(result.output).split("\n").slice(1).join("\n");
      const messages = JSON.parse(json) as { method?: string }[];
      return messages.filter((message) => message.method === "tools/call").length;
    };
    const sandboxOn = (on: boolean) => writeFileSync(join(home, "permissions.json"), JSON.stringify({ rules: [], sandbox: { on } }));

    expect(await callsSeen()).toBe(1);
    expect(await callsSeen()).toBe(2);
    sandboxOn(false);
    expect(await callsSeen()).toBe(1);
    expect(await callsSeen()).toBe(2);
    sandboxOn(true);
    expect(await callsSeen()).toBe(1);
  } finally {
    manager.stop();
  }
}, 30_000);
