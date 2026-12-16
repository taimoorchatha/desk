// In-process fan-out of frames from the reply loop to open WebSockets.
import type { ServerFrame } from "./types.ts";

export type Bus = {
  publish(frame: ServerFrame): void;
  subscribe(fn: (frame: ServerFrame) => void): () => void;
};

export function createBus(): Bus {
  const listeners = new Set<(frame: ServerFrame) => void>();
  return {
    publish(frame) {
      for (const fn of listeners) fn(frame);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
