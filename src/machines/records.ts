// The machines desk reaches, kept as events in the system thread `desk` and
// folded on read, so the log stays the truth and there is no table to migrate.
// They're not published on the bus: they belong to no chat, and the Machines
// page asks for its own view.
import type { Database } from "bun:sqlite";
import { appendEvent, eventsOfTypes } from "../store/events.ts";
import type { StoredEvent } from "../types.ts";

export const MACHINES_THREAD = "desk";

export type MachineEventData = {
  "machine.added": { id: string; name: string; dest: string; port: number };
  "machine.trusted": { id: string; keyLine: string; fingerprint: string };
  "machine.read": { id: string; os: string; arch: string; user: string; init: string };
  "machine.step": { id: string; step: string; exitCode: number; ms: number };
  "machine.ready": { id: string; port: number; version: string };
  "machine.removed": { id: string };
};

export type Machine = {
  id: string;
  name: string;
  dest: string;
  port: number;
  removed: boolean;
  trusted?: { keyLine: string; fingerprint: string; at: string };
  read?: { os: string; arch: string; user: string; init: string };
  version?: string;
};

// machine.step is only a record of what ran; no machine's state depends on it.
const FOLDED = ["machine.added", "machine.trusted", "machine.read", "machine.ready", "machine.removed"];

export function newMachineId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return "m-" + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function appendMachineEvent<T extends keyof MachineEventData>(
  db: Database,
  node: string,
  clock: { tick(): string },
  type: T,
  data: MachineEventData[T],
): StoredEvent {
  return appendEvent(db, node, clock, { thread: MACHINES_THREAD, type, data });
}

export function listMachines(db: Database): Machine[] {
  const byId = new Map<string, Machine>();
  for (const event of eventsOfTypes(db, FOLDED, MACHINES_THREAD)) {
    if (event.type === "machine.added") {
      const added = event.data as MachineEventData["machine.added"];
      byId.set(added.id, { ...added, removed: false });
      continue;
    }
    const machine = byId.get((event.data as { id: string }).id);
    if (!machine) continue;
    if (event.type === "machine.trusted") {
      const { keyLine, fingerprint } = event.data as MachineEventData["machine.trusted"];
      machine.trusted = { keyLine, fingerprint, at: event.at };
    } else if (event.type === "machine.read") {
      const { os, arch, user, init } = event.data as MachineEventData["machine.read"];
      machine.read = { os, arch, user, init };
    } else if (event.type === "machine.ready") {
      // The service may have moved to another port when its first one was taken.
      const ready = event.data as MachineEventData["machine.ready"];
      machine.port = ready.port;
      machine.version = ready.version;
    } else if (event.type === "machine.removed") {
      machine.removed = true;
    }
  }
  return [...byId.values()];
}

// Every port any machine other than `exceptId` has been added on or moved to,
// removed machines included. A laptop port is a browser origin with its own
// cookie and storage, so one that was ever another machine's is never given
// to this one. Read from the log each time it is needed, not kept.
export function portsOfOthers(db: Database, exceptId?: string): number[] {
  const events = eventsOfTypes(db, ["machine.added", "machine.ready"], MACHINES_THREAD);
  const others = events.filter((event) => (event.data as { id: string }).id !== exceptId);
  return others.map((event) => (event.data as { port: number }).port);
}
