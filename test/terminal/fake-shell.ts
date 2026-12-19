// A stand-in for the owner's shell (docs/spec/terminal.md, "Tests"), so no
// test ever starts a real login shell. It reads its PTY raw, echoes short
// input as hex, prints its size on every resize (SIGWINCH), and runs one
// command per line:  env | where | size | flood N | exit N | nohup
// Every reply is one line that starts with a word, so tests can wait for it.
import { openSync } from "node:fs";

const say = (line: string) => process.stdout.write(`${line}\r\n`);
const size = () => `SIZE ${process.stdout.columns}x${process.stdout.rows}`;

function where(): string {
  let hasControllingTty = true;
  try {
    openSync("/dev/tty", "r");
  } catch {
    hasControllingTty = false;
  }
  const ps = Bun.spawnSync(["ps", "-o", "stat=,pgid=,tpgid=,tty=", "-p", String(process.pid)]);
  const [stat, pgid, tpgid, tty] = ps.stdout.toString().trim().split(/\s+/);
  return `WHERE ${JSON.stringify({ cwd: process.cwd(), pid: process.pid, hasControllingTty, isTTY: process.stdin.isTTY, stat, pgid: Number(pgid), tpgid: Number(tpgid), tty })}`;
}

function run(command: string) {
  const [name, arg] = command.trim().split(" ");
  if (name === "env") say(`ENV ${JSON.stringify(process.env)}`);
  if (name === "where") say(where());
  if (name === "size") say(size());
  if (name === "flood") process.stdout.write("z".repeat(Number(arg)));
  if (name === "exit") process.exit(Number(arg));
  // Ignores the hangup and stays alive once its PTY is gone, as a stuck shell would.
  if (name === "nohup") process.on("SIGHUP", () => {});
  if (name === "nohup") setInterval(() => {}, 1000);
  if (name === "nohup") say("NOHUP on");
}

let line = "";
let bytesRead = 0;
process.stdin.setRawMode(true);
process.stdin.on("data", (chunk: Buffer) => {
  bytesRead += chunk.length;
  const echo = chunk.length <= 32 ? chunk.toString("hex") : `${chunk.length} bytes`;
  say(`READ ${echo} total ${bytesRead}`);
  const lines = (line + chunk.toString("latin1")).split(/[\r\n]/);
  // Keep only a command's worth, so a flood of input stays cheap to split.
  line = lines.pop()!.slice(-64);
  for (const command of lines) run(command);
});
process.stdout.on("resize", () => say(size()));
say("READY");
