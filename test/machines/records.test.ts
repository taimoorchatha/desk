import { beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { appendMachineEvent, listMachines, newMachineId, type MachineEventData } from "../../src/machines/records.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { coreMigrations, eventsOfTypes, listThreads, rebuildProjections } from "../../src/store/events.ts";

let db: Database;
const clock = createClock();
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db, coreMigrations);
});

function append<T extends keyof MachineEventData>(type: T, data: MachineEventData[T]) {
  return appendMachineEvent(db, "node-a", clock, type, data);
}

test("machine ids are m- and 12 hex characters", () => {
  expect(newMachineId()).toMatch(/^m-[0-9a-f]{12}$/);
  expect(newMachineId()).not.toBe(newMachineId());
});

test("events go to the system thread and fold into one record per machine", () => {
  const trusted = { id: "m-1", keyLine: "desk-m-1 ssh-ed25519 AAAA", fingerprint: "SHA256:abc" };
  append("machine.added", { id: "m-1", name: "box", dest: "alice@box", port: 14151 });
  const trustedEvent = append("machine.trusted", trusted);
  append("machine.read", { id: "m-1", os: "Linux", arch: "x86_64", user: "alice", init: "systemd" });
  append("machine.step", { id: "m-1", step: "read", exitCode: 0, ms: 40 });
  append("machine.ready", { id: "m-1", port: 14152, version: "0.1.0" });
  append("machine.added", { id: "m-2", name: "mini", dest: "mini", port: 14151 });

  expect(eventsOfTypes(db, ["machine.added"], "desk")).toHaveLength(2);
  expect(listThreads(db)).toEqual([]);
  expect(listMachines(db)).toEqual([
    {
      id: "m-1",
      name: "box",
      dest: "alice@box",
      port: 14152,
      removed: false,
      trusted: { keyLine: trusted.keyLine, fingerprint: trusted.fingerprint, at: trustedEvent.at },
      read: { os: "Linux", arch: "x86_64", user: "alice", init: "systemd" },
      version: "0.1.0",
    },
    { id: "m-2", name: "mini", dest: "mini", port: 14151, removed: false },
  ]);
});

test("a second trust replaces the first, and a removal is kept", () => {
  append("machine.added", { id: "m-1", name: "box", dest: "box", port: 14151 });
  append("machine.trusted", { id: "m-1", keyLine: "old", fingerprint: "SHA256:old" });
  append("machine.trusted", { id: "m-1", keyLine: "new", fingerprint: "SHA256:new" });
  append("machine.removed", { id: "m-1" });
  const [machine] = listMachines(db);
  expect(machine!.trusted!.fingerprint).toBe("SHA256:new");
  expect(machine!.removed).toBe(true);
});

test("the same machines come back after the projections are rebuilt", () => {
  append("machine.added", { id: "m-1", name: "box", dest: "box", port: 14151 });
  append("machine.trusted", { id: "m-1", keyLine: "k", fingerprint: "SHA256:k" });
  append("machine.removed", { id: "m-1" });
  append("machine.added", { id: "m-2", name: "box-2", dest: "box", port: 14151 });
  const before = listMachines(db);
  rebuildProjections(db);
  expect(listMachines(db)).toEqual(before);
  expect(before).toHaveLength(2);
});
