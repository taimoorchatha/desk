// What the probe reads, the same on both systems. A field a system can't
// read is left out rather than guessed.
export type Cores = {
  physical: number;
  logical: number;
  // Apple silicon only
  performance?: number;
  efficiency?: number;
};

export type Memory = {
  totalBytes: number;
  availableBytes: number;
  swapTotalBytes: number;
  swapUsedBytes: number;
  // macOS only: kern.memorystatus_vm_pressure_level
  pressure?: "normal" | "warn" | "critical";
  // Linux only: /proc/pressure/memory "some avg10", in percent
  stallPercent?: number;
};

// From OSThermalNotification.h. Linux servers report none.
export type Heat = "nominal" | "moderate" | "heavy" | "trapping" | "sleeping";

export type Probe = {
  cores(): Cores;
  memory(): Memory;
  heat(): Heat | undefined;
  onBattery(): boolean;
};
