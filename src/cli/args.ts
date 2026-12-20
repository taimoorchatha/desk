// The `desk` command line: which command to run, and the flags that override
// the environment. Flags win over environment variables, which win over defaults.
// It imports nothing of desk's, so it runs before config.ts reads the environment.

// `desk import` and `desk export` (docs/spec/import.md, decision 9).
export type ImportArgs =
  | { verb: "list" }
  | { verb: "run"; source: string; path?: string; dryRun?: boolean; flagSecrets?: boolean }
  | { verb: "undo" | "restore"; batch: string };
// memories: the saved memories too (docs/spec/memory.md, decision 12), which --all includes.
export type ExportArgs = { chats: string[]; all?: boolean; memories?: boolean; out?: string };

export type Command = {
  action: "serve" | "doctor" | "link" | "open" | "uninstall" | "service" | "remote" | "update" | "import" | "export" | "browser-host" | "help" | "version";
  update?: "update" | "check" | "rollback";
  service?: "install" | "uninstall" | "status";
  remote?: { verb: "add" | "ls" | "open" | "update" | "remove"; target?: string; name?: string };
  importing?: ImportArgs;
  exporting?: ExportArgs;
  json?: boolean;
  agents?: boolean;
  connectors?: boolean;
  data?: boolean;
  tunnel?: boolean;
  revokeAll?: boolean;
  port?: number;
  workspace?: string; // as given; config.ts resolves it like DESK_WORKSPACE
};

export const HELP = `Usage: desk [command] [options]

Commands:
  (none)             start desk and open it in the browser
  doctor             check that this machine can run desk, and say how to fix what can't (--json for a machine)
                     (--agents: also start each agent that is on, and time it to ready)
                     (--connectors: also start each local connector server and time its tool list)
  link               print a fresh one-time link that signs a browser in to the running desk
                     (--tunnel: and how to open it from your laptop through ssh)
                     (--revoke-all: instead, sign out every browser signed in to this desk)
  open               open the running desk in your browser, signed in
  uninstall          remove desk's service and this binary, and keep its data
                     (--data: delete its data folder too, once you type delete)
  update             install the newest release in place of this binary, keeping it as desk.previous
                     (--check: only say whether there is one; --rollback: put desk.previous back)
  service install    keep desk running as your user service, through logouts and reboots
  service uninstall  stop the service and remove it
  service status     say whether the service is installed and running (--json for a machine)
  remote add HOST    set desk up on [user@]host, a machine you reach over SSH, one shown step
                     at a time (--name NAME: what to call it here)
  remote ls          list the desks on your other machines, reached through SSH tunnels
  remote open NAME   sign this browser in to the desk on machine NAME
  remote update NAME install this desk's version there
  remote remove NAME take desk off that machine, and forget it here
  import             list the tools desk can import chats from, and how many it finds
  import SOURCE [PATH]
                     bring in the chats of SOURCE, an id from that list, from PATH or where desk
                     found them, while desk is stopped (--dry-run: only show what would come in;
                     --flag-secrets: keep secrets as written and list them, instead of replacing them)
  import undo BATCH  hide the chats one import brought in, and forget its memories; nothing is deleted
  import restore BATCH
                     show them again, and bring its memories back
  export             write chats to a desk-import file, which another desk or tool can import; safe
                     while desk runs (--all, or --chat ID for each chat; --memories: the saved memories,
                     which --all includes; --out FILE, or to the screen)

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

    // After `import`, a word is its source, path or batch, never another command.
    if (command.importing && !arg.startsWith("-")) {
      const importing = command.importing;
      const isBatchVerb = arg === "undo" || arg === "restore";
      if (importing.verb === "list" && isBatchVerb) {
        i += 1;
        if (!args[i]) return `import ${arg} needs a batch id`;
        command.importing = { verb: arg, batch: args[i]! };
        continue;
      }
      if (importing.verb === "list") {
        command.importing = { verb: "run", source: arg };
        continue;
      }
      if (importing.verb === "run" && importing.path === undefined) {
        importing.path = arg;
        continue;
      }
      return `unknown command or option "${arg}"`;
    }

    if (arg === "import" || arg === "export") {
      if (command.action !== "serve") return `give one command at a time, not both ${command.action} and ${arg}`;
      command.action = arg;
      if (arg === "import") command.importing = { verb: "list" };
      else command.exporting = { chats: [] };
      continue;
    }

    if (arg === "--dry-run" || arg === "--flag-secrets") {
      if (command.importing?.verb !== "run") return `${arg} goes only after import SOURCE`;
      if (arg === "--dry-run") command.importing.dryRun = true;
      else command.importing.flagSecrets = true;
      continue;
    }

    if (arg === "--chat" || arg === "--out") {
      i += 1;
      if (!args[i]) return arg === "--chat" ? "--chat needs a chat's id" : "--out needs a file";
      if (!command.exporting) return `${arg} goes only with export`;
      if (arg === "--chat") command.exporting.chats.push(args[i]!);
      else command.exporting.out = args[i];
      continue;
    }

    if (arg === "--all") {
      if (!command.exporting) return "--all goes only with export";
      command.exporting.all = true;
      continue;
    }

    if (arg === "--memories") {
      if (!command.exporting) return "--memories goes only with export";
      command.exporting.memories = true;
      continue;
    }

    // browser-host is left out of HELP: only desk runs it (browser.md, GR-B6).
    const isPlainCommand = arg === "doctor" || arg === "link" || arg === "open" || arg === "uninstall" || arg === "update" || arg === "browser-host";
    if (isPlainCommand) {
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

    // `desk remote` (cloud.md, Increment 2, approved by the owner).
    if (arg === "remote") {
      if (command.action !== "serve") return `give one command at a time, not both ${command.action} and ${arg}`;
      i += 1;
      const verb = args[i];
      const isVerb = verb === "add" || verb === "ls" || verb === "open" || verb === "update" || verb === "remove";
      if (!isVerb) return `remote needs add, ls, open, update or remove, got "${verb ?? ""}"`;
      command.action = "remote";
      command.remote = { verb };
      if (verb === "ls") continue;
      // Taken as written, even with a leading dash: a destination is checked
      // before any use, so it is refused rather than read as an option.
      i += 1;
      if (args[i] === undefined) return `remote ${verb} needs ${verb === "add" ? "[user@]host" : "a machine's name"}`;
      command.remote.target = args[i];
      continue;
    }

    if (arg === "--name") {
      i += 1;
      if (!args[i]) return "--name needs a name";
      if (command.remote?.verb !== "add") return "--name goes only after remote add [user@]host";
      command.remote.name = args[i];
      continue;
    }

    if (arg === "--tunnel") {
      command.tunnel = true;
      continue;
    }

    if (arg === "--revoke-all") {
      command.revokeAll = true;
      continue;
    }

    if (arg === "--check" || arg === "--rollback") {
      if (command.update !== undefined) return "give --check or --rollback, not both";
      command.update = arg === "--check" ? "check" : "rollback";
      continue;
    }

    if (arg === "--json") {
      command.json = true;
      continue;
    }

    if (arg === "--agents") {
      command.agents = true;
      continue;
    }

    if (arg === "--connectors") {
      command.connectors = true;
      continue;
    }

    if (arg === "--data") {
      command.data = true;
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
  const takesJson = command.service === "status" || command.action === "doctor" || command.action === "import";
  if (command.json && !takesJson) return "--json goes only with doctor or service status";
  if (command.agents && command.action !== "doctor") return "--agents goes only with doctor";
  if (command.connectors && command.action !== "doctor") return "--connectors goes only with doctor";
  if (command.tunnel && command.action !== "link") return "--tunnel goes only with link";
  if (command.revokeAll && command.action !== "link") return "--revoke-all goes only with link";
  if (command.revokeAll && command.tunnel) return "give --revoke-all or --tunnel, not both";
  if (command.data && command.action !== "uninstall") return "--data goes only with uninstall";
  if (command.update && command.action !== "update") return `--${command.update} goes only with update`;
  if (command.action === "update") command.update ??= "update";
  if (command.exporting) {
    const { chats, all, memories } = command.exporting;
    if (all && chats.length > 0) return "give --all or --chat, not both";
    if (!all && chats.length === 0 && !memories) return "export needs --all, --memories, or --chat ID for each chat";
  }
  return command;
}
