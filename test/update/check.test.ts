import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUpdateCheck, DAY_MS } from "../../src/update/check.ts";

const folders: string[] = [];
afterAll(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

// A check on a fake clock and a fake GitHub that counts how often it is asked.
function checker(answers: (string | Error)[], enabled = { on: true }) {
  const folder = mkdtempSync(join(tmpdir(), "desk-update-check-"));
  folders.push(folder);
  const file = join(folder, "update-check.json");
  const clock = { now: 1_000_000 };
  let asked = 0;
  const newest = async () => {
    const answer = answers[Math.min(asked++, answers.length - 1)]!;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const available = createUpdateCheck({ file: () => file, current: "0.1.0", enabled: () => enabled.on, newest, now: () => clock.now });
  return { available, clock, file, asked: () => asked };
}

test("GitHub is asked at most once a day, and the answer is kept between asks", async () => {
  const { available, clock, file, asked } = checker(["0.2.0", "0.3.0"]);
  expect(await available()).toBe("0.2.0");
  clock.now += DAY_MS - 1;
  expect(await available()).toBe("0.2.0");
  expect(asked()).toBe(1);
  clock.now += 1;
  expect(await available()).toBe("0.3.0");
  expect(asked()).toBe(2);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ checkedAt: 1_000_000 + DAY_MS, latest: "0.3.0" });
});

test("pages asking at once share one question", async () => {
  const { available, asked } = checker(["0.2.0"]);
  expect(await Promise.all([available(), available(), available()])).toEqual(["0.2.0", "0.2.0", "0.2.0"]);
  expect(asked()).toBe(1);
});

test("a version no newer than this desk's is not offered", async () => {
  const { available } = checker(["0.1.0"]);
  expect(await available()).toBeNull();
});

test("a failed ask counts as the day's and keeps the version found before", async () => {
  const { available, clock, asked } = checker(["0.2.0", new Error("offline")]);
  await available();
  clock.now += DAY_MS;
  expect(await available()).toBe("0.2.0");
  clock.now += 1000;
  expect(await available()).toBe("0.2.0");
  expect(asked()).toBe(2);
});

test("a clock set back, or a broken file, asks again", async () => {
  const { available, clock, file, asked } = checker(["0.2.0"]);
  await available();
  clock.now -= 1000;
  await available();
  writeFileSync(file, "not json");
  await available();
  expect(asked()).toBe(3);
});

test("with the switch off nothing is asked and nothing is offered", async () => {
  const enabled = { on: false };
  const { available, asked } = checker(["0.2.0"], enabled);
  expect(await available()).toBeNull();
  expect(asked()).toBe(0);
  enabled.on = true;
  expect(await available()).toBe("0.2.0");
  enabled.on = false;
  expect(await available()).toBeNull();
});
