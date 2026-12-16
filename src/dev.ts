// `bun run dev`: runs desk and restarts it when anything under src/ changes.
// `bun --watch` only follows the server's own imports, and the page bundle is
// built from index.html at start-up, so it never noticed edits under src/web/.
import type { Subprocess } from "bun";
import { watch } from "node:fs";
import { join } from "node:path";

const srcDir = import.meta.dir;
const mainPath = join(srcDir, "main.ts");

function startDesk(): Subprocess {
  return Bun.spawn(["bun", mainPath], { stdio: ["inherit", "inherit", "inherit"] });
}

let desk = startDesk();
let pending: Timer | undefined;

async function restart() {
  const old = desk;
  old.kill();
  // Wait for the old process to free the port before the new one binds it.
  await old.exited;
  // Another change may have started a new desk while this one waited.
  if (desk !== old) return;
  console.log("desk dev: restarting after a change");
  desk = startDesk();
}

// One editor save can fire several events, so wait for them to settle.
watch(srcDir, { recursive: true }, () => {
  clearTimeout(pending);
  pending = setTimeout(restart, 100);
});

function stop() {
  desk.kill();
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
