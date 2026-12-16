import { expect, spyOn, test } from "bun:test";
import { killLeftovers, processTable } from "../../src/sandbox/processes.ts";

const onMac = process.platform === "darwin";

// The one place `ps` still runs: to check libproc's table against it.
function psTable(): Map<number, number> {
  const ps = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,stat="]);
  const rows = ps.stdout.toString().trim().split("\n").map((line) => line.trim().split(/\s+/));
  const live = rows.filter((row) => !row[2]!.startsWith("Z"));
  return new Map(live.map((row) => [Number(row[0]), Number(row[1])]));
}

test.skipIf(!onMac)("the table holds the same processes and parents as ps -A", () => {
  const fromPs = psTable();
  const table = processTable();
  const parents = new Map(table.map(([pid, parent]) => [pid!, parent!]));
  expect(parents.get(process.pid)).toBe(process.ppid);
  // Processes start and end between the two scans, so compare the overlap.
  const shared = [...fromPs.keys()].filter((pid) => parents.has(pid));
  expect(shared.length).toBeGreaterThan(fromPs.size * 0.9);
  const differing = shared.filter((pid) => parents.get(pid) !== fromPs.get(pid));
  expect(differing).toEqual([]);
});

test.skipIf(!onMac)("a background job's parent is the shell that started it", async () => {
  const shell = Bun.spawn(["/bin/sh", "-c", "sleep 30 & echo $!; wait"], { stdout: "pipe" });
  const reader = shell.stdout.getReader();
  const job = Number(new TextDecoder().decode((await reader.read()).value).trim());
  try {
    const parents = new Map(processTable().map(([pid, parent]) => [pid!, parent!]));
    expect(parents.get(job)).toBe(shell.pid);
  } finally {
    process.kill(job, "SIGKILL");
    shell.kill("SIGKILL");
  }
});

test("cleaning up after a command spawns no process", () => {
  const spawnSync = spyOn(Bun, "spawnSync");
  const spawn = spyOn(Bun, "spawn");
  try {
    killLeftovers(999_999);
    expect(spawnSync).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    spawnSync.mockRestore();
    spawn.mockRestore();
  }
});

test.skipIf(onMac)("off macOS there is no scan: bwrap's pid namespace ends everything", () => {
  expect(processTable()).toEqual([]);
});
