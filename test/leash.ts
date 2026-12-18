// Every process a test or bench starts that could run for long imports this
// first (or gets it through `bun --preload`), so it ends when the process
// that started it ends, even by SIGKILL, when no handler or afterEach runs.
// Orphaned test desks once spun at 99% CPU for days.
import { isMainThread, Worker, workerData } from "node:worker_threads";

const CHECK_MS = 500;

if (isMainThread) {
  // A parent that died before this process finished loading has already
  // handed it to init (ppid 1), and the worker would watch init forever.
  // So a runner that is itself pid 1, as in a container, cannot be leashed.
  const alreadyOrphaned = process.ppid === 1;
  if (alreadyOrphaned) process.kill(process.pid, "SIGKILL");
  new Worker(new URL(import.meta.url), { workerData: { parent: process.ppid } }).unref();
} else {
  // A worker, because a busy loop on the main thread would starve a timer there.
  setInterval(() => {
    const parentGone = process.ppid !== workerData.parent;
    if (parentGone) process.kill(process.pid, "SIGKILL");
  }, CHECK_MS);
}
