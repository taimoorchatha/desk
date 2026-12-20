// The owner's "save memories without asking" folder switch (docs/spec/memory.md, MME).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { savesWithoutAsking } from "../../src/memory/consent.ts";
import { startDesk } from "./server.ts";

let desk: ReturnType<typeof startDesk>;
beforeAll(() => {
  desk = startDesk();
});
afterAll(() => desk.stop());

const permissionsFile = () => join(dirname(desk.deps.settingsFile), "permissions.json");

async function json(path: string, body?: unknown) {
  const res = await desk.api(path, body);
  return { status: res.status, body: res.status === 200 ? await res.json() : await res.text() };
}

function folder(name: string): string {
  const path = join(desk.deps.defaults.workspace, name);
  mkdirSync(path, { recursive: true });
  return path;
}

test("without-asking writes the folder the owner named through the owner's writer, keeping the rest and a version (G507)", async () => {
  const repo = folder("switch");
  const file = permissionsFile();
  const deny = { tool: "run_command", match: "rm *", effect: "deny" };
  writeFileSync(file, JSON.stringify({ rules: [deny], readEnvFiles: { "/w": true } }));

  const on = await json("/api/memory/without-asking", { folder: repo, on: true });
  expect(on.body).toEqual({ saveWithoutAsking: [repo] });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ rules: [deny], readEnvFiles: { "/w": true }, memory: { saveWithoutAsking: [repo] } });
  expect(savesWithoutAsking(file, { scope: { folder: repo } })).toBe(true);
  expect(readdirSync(join(dirname(file), "history", "permissions"))).toHaveLength(1);
  expect((await json("/api/memory")).body.saveWithoutAsking).toEqual([repo]);

  // Turning it on twice lists the folder once.
  await json("/api/memory/without-asking", { folder: repo, on: true });
  expect(JSON.parse(readFileSync(file, "utf8")).memory.saveWithoutAsking).toEqual([repo]);

  expect((await json("/api/memory/without-asking", { folder: repo, on: false })).body).toEqual({ saveWithoutAsking: [] });
  expect(savesWithoutAsking(file, { scope: { folder: repo } })).toBe(false);
  expect((await json("/api/memory/without-asking", { folder: "relative", on: true })).status).toBe(400);
});

// A chat can swap a folder for a link, as swappedFolder guards against
// everywhere else. Following it would loosen a folder the owner never named.
test("without-asking refuses to turn on through a link, naming where it leads", async () => {
  const file = permissionsFile();
  writeFileSync(file, JSON.stringify({ rules: [] }));
  const elsewhere = folder("switch-elsewhere");
  const link = join(desk.deps.defaults.workspace, "switch-link");
  symlinkSync(elsewhere, link);

  const on = await json("/api/memory/without-asking", { folder: link, on: true });
  expect(on.status).toBe(409);
  expect(on.body).toBe(`${link} is now a link to ${elsewhere}; desk won't follow it.`);
  expect(readFileSync(file, "utf8")).toBe(JSON.stringify({ rules: [] }));
  expect(savesWithoutAsking(file, { scope: { folder: elsewhere } })).toBe(false);
});

test("without-asking turns off a listed folder a chat swapped for a link, so swapping it back saves nothing unasked", async () => {
  const file = permissionsFile();
  writeFileSync(file, JSON.stringify({ rules: [] }));
  const repo = folder("switch-swapped");
  const elsewhere = folder("switch-swapped-elsewhere");
  await json("/api/memory/without-asking", { folder: repo, on: true });

  const moved = `${repo}-old`;
  renameSync(repo, moved);
  symlinkSync(elsewhere, repo);
  expect((await json("/api/memory/without-asking", { folder: repo, on: false })).body).toEqual({ saveWithoutAsking: [] });

  rmSync(repo);
  renameSync(moved, repo);
  expect(savesWithoutAsking(file, { scope: { folder: repo } })).toBe(false);
});

test("without-asking leaves a broken permissions.json alone", async () => {
  const file = permissionsFile();
  const broken = JSON.stringify({ rules: [], memory: { saveWithoutAsking: ["/a"], typo: true } });
  writeFileSync(file, broken);
  const res = await json("/api/memory/without-asking", { folder: folder("broken"), on: true });
  expect(res.status).toBe(409);
  expect(res.body).toStartWith("Fix permissions.json first");
  expect(readFileSync(file, "utf8")).toBe(broken);

  writeFileSync(file, "{ not json");
  expect((await json("/api/memory/without-asking", { folder: folder("broken"), on: true })).status).toBe(409);
  expect(readFileSync(file, "utf8")).toBe("{ not json");
});
