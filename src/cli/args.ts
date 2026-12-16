// The `desk` command line: which command to run, and the flags that override
// the environment. Flags win over environment variables, which win over defaults.
// It imports nothing of desk's, so it runs before config.ts reads the environment.

export type Command = {
  action: "serve" | "doctor" | "link" | "service" | "help" | "version";
  service?: "install" | "uninstall" | "status";
  json?: boolean;
  tunnel?: boolean;
  port?: number;
  workspace?: string; // as given; config.ts resolves it like DESK_WORKSPACE
};

export const HELP = `Usage: desk [command] [options]

Commands:
  (none)             start desk and open it in the browser
  doctor             check that this machine can run desk, and say how to fix what can't (--json for a machine)
  link               print a fresh one-time link that signs a browser in to the running desk
                     (--tunnel: and how to open it from your laptop through ssh)
  service install    keep desk running as your user service, through logouts and reboots
  service uninstall  stop the service and remove it
  service status     say whether the service is installed and running (--json for a machine)

Options:
  --port N           serve on port N (default 4141, or DESK_PORT)
  --workspace PATH   the folder new threads work in (default ~/desk-workspace, or DESK_WORKSPACE)
  --version          print the version
  --help             print this help`;

// A string result is the error to print above the help.
export function parseArgs(args: string[]): Command | string {
  const command: Command = { action: "serve" };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") return { action: "help" };
    if (arg === "--version" || arg === "-v") return { action: "version" };

    if (arg === "doctor" || arg === "link") {
      if (command.action !== "serve") return `give one command at a time, not both ${command.action} and ${arg}`;
      command.action = arg;
      continue;
    }

    if (arg === "service") {
      if (command.action !== "serve") return `give one command at a time, not both ${command.action} and ${arg}`;
      i += 1;
      const action = args[i];
      const isAction = action === "install" || action === "uninstall" || action === "status";
      if (!isAction) return `service needs install, uninstall or status, got "${action ?? ""}"`;
      command.action = "service";
      command.service = action;
      continue;
    }

    if (arg === "--tunnel") {
      command.tunnel = true;
      continue;
    }

    if (arg === "--json") {
      command.json = true;
      continue;
    }

    if (arg === "--port") {
      i += 1;
      const port = Number(args[i]);
      const isPort = Number.isInteger(port) && port > 0 && port < 65536;
      if (!isPort) return `--port needs a port number from 1 to 65535, got "${args[i] ?? ""}"`;
      command.port = port;
      continue;
    }

    if (arg === "--workspace") {
      i += 1;
      const folder = args[i];
      if (!folder) return "--workspace needs a folder";
      // Most likely a forgotten value, not a folder; one really named so can be given as ./-name.
      if (folder.startsWith("-")) return `--workspace needs a folder, got "${folder}"`;
      command.workspace = folder;
      continue;
    }

    return `unknown command or option "${arg}"`;
  }
  const takesJson = command.service === "status" || command.action === "doctor";
  if (command.json && !takesJson) return "--json goes only with doctor or service status";
  if (command.tunnel && command.action !== "link") return "--tunnel goes only with link";
  return command;
}
