// The machine facts, read without spawning anything. QF2 puts them on a timer.
import { linuxProbe } from "./linux.ts";
import { macProbe } from "./macos.ts";
import type { Probe } from "./types.ts";

export type { Cores, Heat, Memory, Probe } from "./types.ts";

export const probe: Probe = process.platform === "darwin" ? macProbe : linuxProbe;
