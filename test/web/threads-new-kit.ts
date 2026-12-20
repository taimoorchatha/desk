// The New thread panel draws the threads.new slot, which the threads package
// defines. A test that renders the panel alone registers that package first.
import { threads } from "../../src/web/packages/threads/index.ts";
import { register, registeredIds, unregister } from "../../src/web/slots.tsx";

// Returns what puts the registry back as it was.
export function withThreadsPackage(): () => void {
  if (registeredIds().includes("threads")) return () => {};
  register(threads);
  return () => unregister("threads");
}
