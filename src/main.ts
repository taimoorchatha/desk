// Entry point: the `desk` command. config.ts reads the environment as it
// loads, so nothing that imports it may load before the command line is read:
// the flags go into the environment first and win over it, and --help and
// --version answer even when a variable is bad.
import packageJson from "../package.json";
import { HELP, parseArgs } from "./cli/args.ts";

const command = parseArgs(process.argv.slice(2));
if (typeof command === "string") {
  console.error(`desk: ${command}\n\n${HELP}`);
  process.exit(2);
}
if (command.action === "help") {
  console.log(HELP);
  process.exit(0);
}
if (command.action === "version") {
  console.log(`desk ${packageJson.version}`);
  process.exit(0);
}
if (command.port !== undefined) process.env.DESK_PORT = String(command.port);
if (command.workspace !== undefined) process.env.DESK_WORKSPACE = command.workspace;

const { config } = await import("./config.ts").catch((err: Error) => {
  console.error(`desk: ${err.message}`);
  process.exit(2);
});

if (command.action === "doctor") {
  const { doctor, formatCheck } = await import("./cli/doctor.ts");
  const { createConnection } = await import("./llm/connection.ts");
  const connection = config.forceFakeLlm ? null : createConnection({ home: config.home, env: process.env, forceFake: false });
  const checks = await doctor({ connection, home: config.home, port: config.port });
  if (command.json) console.log(JSON.stringify(checks));
  else for (const check of checks) console.log(formatCheck(check));
  process.exit(checks.every((check) => check.ok) ? 0 : 1);
}

if (command.action === "link") {
  const { linkSocketPath, requestLink, requestRevokeAll } = await import("./http/link.ts");
  try {
    if (command.revokeAll) {
      const { signedOut, port } = await requestRevokeAll(linkSocketPath(config.home));
      const browsers = signedOut === 1 ? "1 browser" : `${signedOut} browsers`;
      console.log(`Signed out ${browsers}. That was the desk on port ${port}. Run \`desk link\` to sign one in again.`);
      process.exit(0);
    }
    const link = await requestLink(linkSocketPath(config.home));
    // The third way in (cloud.md, Increment 2): how to reach this desk from a laptop through ssh.
    const { tunnelText } = await import("./service/tunnel.ts");
    console.log(command.tunnel ? tunnelText(link) : link);
    process.exit(0);
  } catch (err) {
    console.error(`desk: ${(err as Error).message}`);
    process.exit(1);
  }
}

// `desk service` (cloud.md, Increment 2, approved by the owner): keeps desk
// running on a box the owner reaches through an SSH tunnel.
if (command.action === "service") {
  const { runService } = await import("./service/index.ts");
  const workspace = command.workspace === undefined ? undefined : config.defaults.workspace;
  process.exit(await runService(command.service!, { port: config.port, workspace, json: command.json === true }));
}

// `desk remote` (cloud.md, Increment 2, approved by the owner): asks the
// running desk, over link.sock, about the desks on the owner's other machines.
if (command.action === "remote") {
  const { linkSocketPath } = await import("./http/link.ts");
  const { runRemoteCommand } = await import("./cli/remote.ts");
  try {
    await runRemoteCommand(command.remote!, linkSocketPath(config.home));
    process.exit(0);
  } catch (err) {
    console.error(`desk: ${(err as Error).message}`);
    process.exit(1);
  }
}

await import("./serve.ts");
