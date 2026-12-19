import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSettings, writeSettings } from "../../src/settings/file.ts";

let folder: string;
let file: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "desk-endpoints-"));
  file = join(folder, "settings.json");
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

const ollama = { id: "ollama", name: "Ollama", kind: "ollama", baseUrl: "http://localhost:11434/v1" };

test("an address read back from a hand-edited file has localhost turned into 127.0.0.1", () => {
  writeFileSync(file, JSON.stringify({ endpoints: [ollama], defaults: { provider: "ollama" } }));
  const { settings, problem } = readSettings(file);
  expect(problem).toBeUndefined();
  expect(settings.endpoints![0]!.baseUrl).toBe("http://127.0.0.1:11434/v1");
  expect(settings.defaults?.provider).toBe("ollama");
  writeSettings(file, settings);
  expect(JSON.parse(readFileSync(file, "utf8")).endpoints[0].baseUrl).toBe("http://127.0.0.1:11434/v1");
});

test("an address with a password or query is a problem, not a saved endpoint", () => {
  for (const baseUrl of ["http://me:hunter2@127.0.0.1:8000/v1", "http://127.0.0.1:8000/v1?key=hunter2"]) {
    writeFileSync(file, JSON.stringify({ endpoints: [{ ...ollama, baseUrl }] }));
    const { settings, problem } = readSettings(file);
    expect(settings).toEqual({});
    expect(problem).toContain("endpoints");
    expect(problem).not.toContain("hunter2");
  }
});

test("two endpoints can't share an id, and an id is a plain word", () => {
  writeFileSync(file, JSON.stringify({ endpoints: [ollama, ollama] }));
  expect(readSettings(file).problem).toContain("share an id");
  writeFileSync(file, JSON.stringify({ endpoints: [{ ...ollama, id: "../x" }] }));
  expect(readSettings(file).problem).toContain("id");
});

test("an endpoint can't take the id desk's own Anthropic provider has", () => {
  writeFileSync(file, JSON.stringify({ endpoints: [{ ...ollama, id: "anthropic" }] }));
  const { settings, problem } = readSettings(file);
  expect(settings).toEqual({});
  expect(problem).toContain("anthropic");
});

test("a key written into an endpoint is dropped, never saved with the settings", () => {
  writeFileSync(file, JSON.stringify({ endpoints: [{ ...ollama, apiKey: "sk-secret" }] }));
  const { settings } = readSettings(file);
  writeSettings(file, settings);
  expect(readFileSync(file, "utf8")).not.toContain("sk-secret");
});

test("an endpoint can't take an agent's id, so a chat's provider names one or the other", () => {
  for (const id of ["kiro", "codex", "claude-code", "fake"]) {
    writeFileSync(file, JSON.stringify({ endpoints: [{ ...ollama, id }] }));
    const { settings, problem } = readSettings(file);
    expect(settings).toEqual({});
    expect(problem).toContain("agent");
  }
});
