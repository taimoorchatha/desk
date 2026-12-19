// A stand-in for desk's browser host (src/browser/host.ts) that speaks its
// protocol without Playwright, for test/browser/sessions.test.ts. Its ops act
// out what a real host can do wrong. A `sleep` stands in for Chromium.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

let chromium: ReturnType<typeof spawn> | undefined;
const send = (reply: object) => process.stdout.write(`${JSON.stringify(reply)}\n`);

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const { id, op, args } = JSON.parse(line);
  if (op === "start") {
    chromium = spawn("sleep", ["30"], { stdio: "ignore" });
    send({ id, ok: true, result: { started: true } });
  } else if (op === "echo") {
    send({ id, ok: true, result: { args, chromium: chromium?.pid } });
  } else if (op === "env") {
    const { TMPDIR, MAC_CHROMIUM_TMPDIR } = process.env;
    send({ id, ok: true, result: { cwd: process.cwd(), TMPDIR, MAC_CHROMIUM_TMPDIR, names: Object.keys(process.env) } });
  } else if (op === "slow") {
    await Bun.sleep(args.ms);
    send({ id, ok: true, result: { slept: args.ms } });
  } else if (op === "fail") {
    send({ id, ok: false, error: "e7 isn't on the current page." });
  } else if (op === "frame") {
    send({ event: "frame", jpeg: "/9j/4AAQ" });
    send({ id, ok: true, result: {} });
  } else if (op === "malformed") {
    process.stdout.write("this is not a reply\n");
  } else if (op === "huge") {
    process.stdout.write(`{"id":${id},"ok":true,"result":{"text":"${"a".repeat(1_100_000)}"}}\n`);
  }
  // "hang" answers nothing.
}
// desk closed stdin: Chromium goes with the host.
chromium?.kill("SIGKILL");
