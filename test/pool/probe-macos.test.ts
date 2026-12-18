import { expect, test } from "bun:test";
import { macProbe } from "../../src/pool/probe/macos.ts";

const onMac = process.platform === "darwin";

// The one place sysctl still runs as a program: to check the ffi reads.
function sysctlValue(name: string): string {
  return Bun.spawnSync(["/usr/sbin/sysctl", "-n", name]).stdout.toString().trim();
}

test.skipIf(!onMac)("cores match sysctl", () => {
  const cores = macProbe.cores();
  expect(cores.physical).toBe(Number(sysctlValue("hw.physicalcpu")));
  expect(cores.logical).toBe(Number(sysctlValue("hw.logicalcpu")));
});

test.skipIf(!onMac)("memory pressure matches sysctl's level", () => {
  const names: Record<string, string> = { "1": "normal", "2": "warn", "4": "critical" };
  const before = names[sysctlValue("kern.memorystatus_vm_pressure_level")];
  const read = macProbe.memory().pressure;
  const after = names[sysctlValue("kern.memorystatus_vm_pressure_level")];
  expect([before, after]).toContain(read!);
});

test.skipIf(!onMac)("swap matches sysctl's total, and used never exceeds it", () => {
  const memory = macProbe.memory();
  const totalMegabytes = Number(sysctlValue("vm.swapusage").match(/total = ([\d.]+)M/)![1]);
  expect(memory.swapTotalBytes / 1024 ** 2).toBeCloseTo(totalMegabytes, 0);
  expect(memory.swapUsedBytes).toBeLessThanOrEqual(memory.swapTotalBytes);
  expect(memory.availableBytes).toBeGreaterThan(0);
  expect(memory.availableBytes).toBeLessThanOrEqual(memory.totalBytes);
});

test.skipIf(!onMac)("heat is one of the five levels and power is a boolean", () => {
  expect(["nominal", "moderate", "heavy", "trapping", "sleeping"]).toContain(macProbe.heat()!);
  expect(typeof macProbe.onBattery()).toBe("boolean");
});
