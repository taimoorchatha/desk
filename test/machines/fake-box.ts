// A stand-in for ssh and ssh-keygen that plays a whole box, so tests never
// reach a real host. `ssh -G` prints a plain config, the host-key probe is
// given a key, a command is answered from `replies`, and a tunnel (-L)
// listens on its port and answers 401, as the box's desk does through a real
// one, until its stdin closes, as `cat` on the box does. Like OpenSSH, it
// then stays for as long as a connection is open through it: GET /hold is one
// that never ends, as a tab's live socket is.
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Machines } from "../../src/machines/index.ts";

export type Reply = { exitCode?: number; stdout?: string; delayMs?: number };
// exitCode makes every ssh but the probe fail at once; log goes into the -E file, where ssh
// writes its own messages; silent is a tunnel that never answers a request;
// key is the blob the probe is offered; config is more lines for `ssh -G` to
// print; replies are keyed by a command's words joined by spaces, or else by
// its first word.
// noEcho: the ssh never sends back what is written to `cat`, as no ssh of desk's would for a stranger on the port.
export type BoxScenario = { exitCode?: number; log?: string; silent?: boolean; noEcho?: boolean; key?: string; config?: string; replies?: Record<string, Reply> };

export function makeFakeBox() {
  const dir = mkdtempSync(join(tmpdir(), "desk-fake-box-"));
  const path = join(dir, "ssh");
  writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${import.meta.path}' '${dir}' "$@"\n`);
  chmodSync(path, 0o755);
  const answer = (scenario: BoxScenario) => writeFileSync(join(dir, "scenario.json"), JSON.stringify(scenario));
  answer({});
  writeFileSync(join(dir, "runs.jsonl"), "");
  // Each run's argv.
  const runs = () => readFileSync(join(dir, "runs.jsonl"), "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as string[]);
  return { path, answer, runs };
}

export const CODE = "c0de".repeat(16);
export const signInUrl = (port: number) => `http://127.0.0.1:${port}/setup?code=${CODE}`;

// The replies of a box that already runs desk as a service on `port`: nothing to install.
export function adoptedBox(port: number): Record<string, Reply> {
  const status = { installed: true, running: true, port, version: "0.0.9", linger: null };
  return {
    uname: { stdout: "Darwin arm64\n" },
    id: { stdout: "alice\n" },
    ".local/bin/desk --version": { stdout: "desk 0.0.9\n" },
    ".local/bin/desk service status --json": { stdout: JSON.stringify(status) },
    ".local/bin/desk doctor --json": { stdout: "[]" },
    ".local/bin/desk link": { stdout: signInUrl(port) + "\n" },
  };
}

// Adds alice@box and answers every step up to the open one.
export async function walkAdd(machines: Machines, tunnel: "run" | "skip" = "run"): Promise<string> {
  const id = await machines.add("alice@box");
  await machines.answer(id, "config", "run");
  const shown = machines.view(id)!.steps.find((step) => step.id === "host-key")!.fingerprint!;
  await machines.answer(id, "host-key", "trust", shown.sha256);
  for (const step of ["login", "read", "doctor"]) await machines.answer(id, step, "run");
  await machines.answer(id, "tunnel", tunnel);
  return id;
}

if (import.meta.main) {
  const [dir, ...argv] = process.argv.slice(2) as [string, ...string[]];
  const scenario: BoxScenario = JSON.parse(readFileSync(join(dir, "scenario.json"), "utf8"));
  appendFileSync(join(dir, "runs.jsonl"), JSON.stringify(argv) + "\n");
  const option = (name: string) => argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);

  // ssh-keygen -F: the owner's own known_hosts hasn't seen this host.
  if (argv[0] === "-F") process.exit(1);
  if (argv[0] === "-G") {
    console.log(`hostname box.example.com\nport 22\nuser alice\n${scenario.config ?? ""}`);
    process.exit(0);
  }
  // The probe pins nothing, so it reads the key even when every other ssh would stop at it.
  if (option("StrictHostKeyChecking") === "accept-new") {
    appendFileSync(option("UserKnownHostsFile")!, `${option("HostKeyAlias")} ssh-ed25519 ${scenario.key ?? "AAAAkey1"}\n`);
    process.exit(255);
  }
  if (scenario.log && argv.includes("-E")) appendFileSync(argv[argv.indexOf("-E") + 1]!, scenario.log);
  if (scenario.exitCode !== undefined) process.exit(scenario.exitCode);

  if (argv.includes("-L")) {
    const port = Number(argv[argv.indexOf("-L") + 1]!.split(":")[1]);
    let held = 0;
    const hold = (req: Request) => {
      held += 1;
      req.signal.addEventListener("abort", () => (held -= 1));
      return new Response(new ReadableStream({ start: (stream) => stream.enqueue("held\n") }));
    };
    const fetch = (req: Request) => (new URL(req.url).pathname === "/hold" ? hold(req) : new Response("Unauthorized", { status: 401 }));
    if (!scenario.silent) Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 0, fetch });
    // A killed desk's tunnel must outlive it, so no leash: a cap far above any test.
    setTimeout(() => process.exit(0), 120_000);
    // `cat` on the box: whatever desk writes to the pipe comes back.
    for await (const chunk of Bun.stdin.stream()) if (!scenario.noEcho) await Bun.write(Bun.stdout, chunk);
    while (held > 0) await Bun.sleep(20);
    process.exit(0);
  }
  const words = argv.slice(argv.indexOf("--") + 2);
  const reply = scenario.replies?.[words.join(" ")] ?? scenario.replies?.[words[0]!] ?? {};
  if (!argv.includes("-n")) await Bun.stdin.text();
  await Bun.sleep(reply.delayMs ?? 0);
  await Bun.write(Bun.stdout, reply.stdout ?? "");
  process.exit(reply.exitCode ?? 0);
}
