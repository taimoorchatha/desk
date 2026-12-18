import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countPhysicalCores, parseMeminfo, parsePressure, readCores, readEach, readOnBattery } from "../../src/pool/probe/linux.ts";

// Trimmed from a real /proc/meminfo; the other lines must be ignored.
const MEMINFO = `MemTotal:       16384000 kB
MemFree:          500000 kB
MemAvailable:    9000000 kB
Buffers:          200000 kB
SwapCached:            0 kB
SwapTotal:       2097152 kB
SwapFree:        1572864 kB
`;

test("meminfo gives bytes, with available memory rather than free memory", () => {
  expect(parseMeminfo(MEMINFO)).toEqual({
    totalBytes: 16384000 * 1024,
    availableBytes: 9000000 * 1024,
    swapTotalBytes: 2097152 * 1024,
    swapUsedBytes: (2097152 - 1572864) * 1024,
  });
});

test("a kernel with no swap and no MemAvailable reads as zero, not NaN", () => {
  const memory = parseMeminfo("MemTotal: 1000 kB\nMemFree: 400 kB\n");
  expect(memory).toEqual({ totalBytes: 1024000, availableBytes: 0, swapTotalBytes: 0, swapUsedBytes: 0 });
});

test("memory pressure is the some line's ten-second average, not the full line's", () => {
  const text = "some avg10=12.50 avg60=3.00 avg300=1.00 total=99\nfull avg10=7.00 avg60=1.00 avg300=0.00 total=5\n";
  expect(parsePressure(text)).toBe(12.5);
});

test("no pressure file, or a changed one, gives no number", () => {
  expect(parsePressure("")).toBeUndefined();
  expect(parsePressure("some total=1\n")).toBeUndefined();
});

test("hyperthreads of one core count once", () => {
  const fourThreads = ["0:0", "0:0", "0:1", "0:1"];
  expect(countPhysicalCores(fourThreads)).toBe(2);
});

test("the same core id on two sockets is two cores", () => {
  expect(countPhysicalCores(["0:0", "1:0"])).toBe(2);
});

test("only whole cpuN folders are read, never cpufreq or cpuidle beside them", () => {
  const cpus = mkdtempSync(join(tmpdir(), "desk-cpus-"));
  for (const name of ["cpu0", "cpu1", "cpufreq", "cpuidle"]) {
    mkdirSync(join(cpus, name, "topology"), { recursive: true });
    writeFileSync(join(cpus, name, "topology", "core_id"), `${name}\n`);
  }
  expect(readEach(cpus, "topology/core_id", /^cpu\d+$/)).toEqual(["cpu0\n", "cpu1\n"]);
});

test("a folder that does not exist reads as no entries", () => {
  expect(readEach("/nonexistent-desk-folder", "status", /./)).toEqual([]);
});

function writeFile(root: string, path: string, text: string) {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
}

function addCpu(cpus: string, n: number, online: boolean, core = n) {
  writeFile(cpus, `cpu${n}/online`, online ? "1\n" : "0\n");
  if (!online) return; // the kernel removes topology/ when a CPU goes offline
  writeFile(cpus, `cpu${n}/topology/physical_package_id`, "0\n");
  writeFile(cpus, `cpu${n}/topology/core_id`, `${core}\n`);
}

test("SMT off: four cores with their siblings offline is still four cores", () => {
  const cpus = mkdtempSync(join(tmpdir(), "desk-cpus-"));
  for (let n = 0; n < 4; n++) addCpu(cpus, n, true);
  for (let n = 4; n < 8; n++) addCpu(cpus, n, false);
  expect(readCores(cpus, 4)).toEqual({ physical: 4, logical: 4 });
});

test("one hyperthread offline never makes more cores than threads", () => {
  const cpus = mkdtempSync(join(tmpdir(), "desk-cpus-"));
  addCpu(cpus, 0, true, 0);
  addCpu(cpus, 1, true, 1);
  addCpu(cpus, 2, true, 0);
  addCpu(cpus, 3, false);
  expect(readCores(cpus, 3)).toEqual({ physical: 2, logical: 3 });
});

test("hidden topology counts every CPU as a core", () => {
  const cpus = mkdtempSync(join(tmpdir(), "desk-cpus-"));
  mkdirSync(join(cpus, "cpu0"), { recursive: true });
  expect(readCores(cpus, 2)).toEqual({ physical: 2, logical: 2 });
});

function addSupply(root: string, name: string, files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) writeFile(root, `${name}/${file}`, `${text}\n`);
}

const unplugged = (type = "Battery", status = "Discharging") => ({ type, status });

test("on battery is found by type, whatever the driver names the battery", () => {
  const supplyNames = ["BAT0", "qcom-battmgr-bat", "macsmc-battery"];
  for (const name of supplyNames) {
    const supplies = mkdtempSync(join(tmpdir(), "desk-power-"));
    addSupply(supplies, name, unplugged());
    expect(readOnBattery(supplies)).toBe(true);
  }
});

test("a discharging Bluetooth mouse on a desktop on mains is not on battery", () => {
  const supplies = mkdtempSync(join(tmpdir(), "desk-power-"));
  addSupply(supplies, "AC", { type: "Mains", online: "1" });
  addSupply(supplies, "hid-1-battery-0", { ...unplugged(), scope: "Device" });
  expect(readOnBattery(supplies)).toBe(false);
});

test("a charging laptop, a full one, and a server with no supplies are not on battery", () => {
  const charging = mkdtempSync(join(tmpdir(), "desk-power-"));
  addSupply(charging, "BAT0", unplugged("Battery", "Charging"));
  expect(readOnBattery(charging)).toBe(false);
  expect(readOnBattery(mkdtempSync(join(tmpdir(), "desk-power-")))).toBe(false);
  expect(readOnBattery("/nonexistent-desk-folder")).toBe(false);
});
