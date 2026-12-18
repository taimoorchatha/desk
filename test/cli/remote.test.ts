// `desk remote`, against a desk whose machines talk to a fake ssh.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../../src/cli/args.ts";
import { runRemoteCommand } from "../../src/cli/remote.ts";
import { linkSocketPath, serveLinkSocket } from "../../src/http/link.ts";
import { machinesHandler } from "../../src/http/machines.ts";
import { createMachines, type Machines } from "../../src/machines/index.ts";
import { createClock } from "../../src/node/clock.ts";
import { migrate, openDb } from "../../src/store/db.ts";
import { coreMigrations } from "../../src/store/events.ts";
import { adoptedBox, makeFakeBox, signInUrl, walkAdd } from "../machines/fake-box.ts";
import { freePort, runDesk, startDesk, tempHome } from "./run.ts";

const savedHome = process.env.HOME;
// Short, because a unix socket path must fit in about 100 bytes.
const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "dk-")));
beforeAll(() => {
  process.env.HOME = fakeHome;
});
afterAll(() => {
  process.env.HOME = savedHome;
});

let fake: ReturnType<typeof makeFakeBox>;
let machines: Machines;
let server: ReturnType<typeof serveLinkSocket>;
let boxPort: number;
const socket = linkSocketPath(fakeHome);
beforeEach(() => {
  const db = openDb(":memory:");
  migrate(db, coreMigrations);
  fake = makeFakeBox();
  boxPort = freePort();
  fake.answer({ replies: adoptedBox(boxPort) });
  const release = { checkout: null, execPath: "/nowhere", compiled: false };
  machines = createMachines({ db, node: "node-a", clock: createClock(), home: join(fakeHome, ".desk"), laptopPort: 14151, ports: { first: 14152, last: 65535 }, version: "0.1.0", release, ssh: fake.path, keygen: fake.path });
  server = serveLinkSocket(socket, () => "a-link", machinesHandler(machines));
});
afterEach(async () => {
  server.stop(true);
  await machines.stop();
});

// What the terminal printed and handed to the browser, with the owner's
// answers typed in order; once they run out, every answer is empty.
function terminal(answers: string[] = []) {
  const lines: string[] = [];
  const opened: string[] = [];
  const ask = async (question: string) => {
    lines.push(question);
    return answers.shift() ?? "";
  };
  return { lines, opened, ask, print: (line: string) => lines.push(line), openBrowser: (url: string) => opened.push(url), text: () => lines.join("\n") };
}
const ranOnBox = () => fake.runs().filter((argv) => argv.includes("StrictHostKeyChecking=yes")).map((argv) => argv.slice(argv.indexOf("--") + 2).join(" "));

test("the command line reads the remote commands, and a destination as written", () => {
  const add = { verb: "add" as const, target: "-oProxyCommand=touch /tmp/x", name: "studio" };
  expect(parseArgs(["remote", "add", "-oProxyCommand=touch /tmp/x", "--name", "studio"])).toEqual({ action: "remote", remote: add });
  expect(parseArgs(["remote", "remove", "box"])).toEqual({ action: "remote", remote: { verb: "remove", target: "box" } });
  expect(parseArgs(["remote", "add"])).toBe("remote add needs [user@]host");
  expect(parseArgs(["remote", "ls", "--name", "x"])).toBe("--name goes only after remote add [user@]host");
  expect(parseArgs(["remote", "ls"])).toEqual({ action: "remote", remote: { verb: "ls" } });
  expect(parseArgs(["remote", "open", "box"])).toEqual({ action: "remote", remote: { verb: "open", target: "box" } });
  expect(parseArgs(["remote", "open"])).toBe("remote open needs a machine's name");
  expect(parseArgs(["remote", "shell"])).toBe('remote needs add, ls, open, update or remove, got "shell"');
  expect(parseArgs(["remote"])).toBe('remote needs add, ls, open, update or remove, got ""');
  expect(parseArgs(["doctor", "remote", "ls"])).toBe("give one command at a time, not both doctor and remote");
});

test("ls lists each machine with its state, or says how to add one", async () => {
  const none = terminal();
  await runRemoteCommand({ verb: "ls" }, socket, none);
  expect(none.lines).toEqual(["No machines yet. Add one with `desk remote add [user@]host`."]);

  await walkAdd(machines);
  const one = terminal();
  await runRemoteCommand({ verb: "ls" }, socket, one);
  expect(one.lines).toEqual([`box  alice@box  ready  port ${boxPort}  desk 0.0.9`]);

  // A machine whose tunnel won't start says why on its own line.
  server.stop(true);
  const offline = { id: "m-1", name: "box", dest: "alice@box", port: 14152, state: "offline", why: "your ~/.ssh/config gives alice@box localforward" };
  server = serveLinkSocket(socket, () => "a-link", () => Response.json({ machines: [offline] }));
  const why = terminal();
  await runRemoteCommand({ verb: "ls" }, socket, why);
  expect(why.lines).toEqual(["box  alice@box  offline  port 14152  desk not set up", "  your ~/.ssh/config gives alice@box localforward"]);
});

test("open prints the box's sign-in link and hands it to the browser once", async () => {
  await walkAdd(machines);
  const shown = terminal();
  await runRemoteCommand({ verb: "open", target: "box" }, socket, shown);
  expect(shown.opened).toEqual([signInUrl(boxPort)]);
  expect(shown.lines.join("\n")).toContain(signInUrl(boxPort));

  await expect(runRemoteCommand({ verb: "open", target: "nope" }, socket, shown)).rejects.toThrow('no machine is named "nope"; `desk remote ls` lists them');
  fake.answer({ replies: { ".local/bin/desk link": { stdout: "https://evil.example/" } } });
  await expect(runRemoteCommand({ verb: "open", target: "box" }, socket, shown)).rejects.toThrow("box's desk gave no sign-in link");
  expect(shown.opened).toHaveLength(1);
});

test("the browser opener is given nothing but a sign-in link, whatever answers on the socket", async () => {
  server.stop(true);
  const listed = { machines: [{ id: "m-1", name: "box", dest: "alice@box", port: 14152, state: "ready" }] };
  const answer = (path: string) => Response.json(path === "" ? listed : { url: "file:///etc/passwd" });
  server = serveLinkSocket(socket, () => "a-link", (_req, path) => answer(path));
  const shown = terminal();
  await expect(runRemoteCommand({ verb: "open", target: "box" }, socket, shown)).rejects.toThrow("desk gave no sign-in link for the box");
  expect(shown.opened).toEqual([]);
});

test("desk remote reaches the running desk, and with none says how to start one or go without", async () => {
  const { base, env } = tempHome();
  const none = runDesk(["remote", "ls"], env);
  expect(none.code).toBe(1);
  expect(none.stderr).toBe("desk: desk isn't running on this laptop. Start it with `desk`, or run `desk link --tunnel` on the box and follow what it prints.\n");

  const { proc } = await startDesk(["--port", String(freePort())], env);
  try {
    const listed = runDesk(["remote", "ls"], env);
    expect([listed.code, listed.stdout]).toEqual([0, "No machines yet. Add one with `desk remote add [user@]host`.\n"]);
    expect(runDesk(["remote", "open", "box"], env).stderr).toBe('desk: no machine is named "box"; `desk remote ls` lists them\n');
    // With stdin closed nothing is answered, so the add lists its steps, runs none and stops.
    const added = runDesk(["remote", "add", "alice@box"], env).stdout;
    expect(added).toContain("1. Check your SSH config");
    expect(added).toEndWith("Stopped.\n");
    expect(runDesk(["remote", "ls"], env).stdout).toStartWith("box  alice@box  failed");
    expect(runDesk(["remote", "remove", "box"], env).stdout).toBe("Forgot box.\n");
  } finally {
    proc.kill();
    await proc.exited;
    rmSync(base, { recursive: true, force: true });
  }
}, 20_000);

test("add lists the steps, shows each command and asks before it runs, then opens the box signed in", async () => {
  const shown = terminal(["y", "yes", "y", "y", "y", "y"]);
  await runRemoteCommand({ verb: "add", target: "alice@box", name: "studio" }, socket, shown);
  const text = shown.text();
  expect(text).toContain("1. Check your SSH config\n2. Trust the box's host key\n3. Log in");
  expect(text).toContain("  $ ssh -G alice@box");
  expect(text).toContain("  ssh-ed25519 SHA256:");
  expect(text).toContain("Your own ssh hasn't seen this host.");
  expect(text).toContain("$ ssh alice@box uname -sm");
  expect(shown.opened).toEqual([signInUrl(boxPort)]);
  expect(machines.list()).toMatchObject([{ name: "studio", state: "ready" }]);
});

test("anything but yes to the host key stops the add, and nothing logs in to the box", async () => {
  const shown = terminal(["y", "y"]);
  await runRemoteCommand({ verb: "add", target: "alice@box" }, socket, shown);
  expect(shown.lines.at(-1)).toBe("Stopped.");
  expect(ranOnBox()).toEqual([]);
  expect(machines.list()).toMatchObject([{ state: "failed" }]);

  // Adding it again goes on with a fresh setup; a closed stdin answers nothing, so it stops at once.
  const again = terminal();
  await runRemoteCommand({ verb: "add", target: "alice@box" }, socket, again);
  expect(again.lines.at(-1)).toBe("Stopped.");
  expect(machines.list()).toHaveLength(1);
});

test("a destination that could carry an option or a command is refused before desk or ssh is asked", async () => {
  for (const target of ["-oProxyCommand=touch /tmp/x", "a;touch /tmp/x"]) {
    await expect(runRemoteCommand({ verb: "add", target }, socket, terminal(["y"]))).rejects.toThrow("[user@]host");
  }
  expect(fake.runs()).toEqual([]);
  expect(machines.list()).toEqual([]);
  // Even with no desk running, the refusal comes first.
  const { base, env } = tempHome();
  expect(runDesk(["remote", "add", "a;touch /tmp/x"], env).stderr).toStartWith("desk: a machine is [user@]host");
  rmSync(base, { recursive: true, force: true });
});

test("a root step shows its line and desk never runs it", async () => {
  fake.answer({ replies: { ...adoptedBox(boxPort), uname: { stdout: "Linux x86_64\n" }, bwrap: { exitCode: 127 } } });
  const shown = terminal(["y", "yes", "y", "y", "y", "y", "n"]);
  await runRemoteCommand({ verb: "add", target: "alice@box" }, socket, shown);
  expect(shown.text()).toMatch(/  \$ ssh -t -o StrictHostKeyChecking=yes -o UserKnownHostsFile=\S+machines\/known_hosts .* -o HostKeyAlias=desk-m-[0-9a-f]{12} alice@box sudo apt-get install -y bubblewrap/);
  expect(shown.text()).toContain("desk won't run that.");
  expect(ranOnBox().filter((command) => command.includes("sudo") || command.includes("apt-get"))).toEqual([]);
  expect(ranOnBox().filter((command) => command === "bwrap --version")).toHaveLength(2);
  expect(shown.lines.at(-1)).toBe("Stopped.");
});

test("a changed host key ends the command, and adding the box again shows both keys", async () => {
  await walkAdd(machines);
  fake.answer({ exitCode: 255, log: "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\n", key: "AAAAkey2" });
  const removing = runRemoteCommand({ verb: "remove", target: "box" }, socket, terminal(["y", "y"]));
  await expect(removing).rejects.toThrow("box answered with a different host key than the one you trusted. desk won't connect.");

  const shown = terminal(["y", "no"]);
  await runRemoteCommand({ verb: "add", target: "alice@box" }, socket, shown);
  expect(shown.text()).toMatch(/different host key than the one you trusted on \d+ \w+ \d{4} \(was SHA256:/);
  expect(shown.lines.at(-1)).toBe("Stopped.");
  // Declined, the new key stays untrusted and the machine stays marked, so the question can be asked again.
  expect(machines.list()[0]!.state).toBe("host-key-changed");
});

test("a box whose key changed is removed without logging in to it", async () => {
  await walkAdd(machines);
  fake.answer({ exitCode: 255, log: "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\n", key: "AAAAkey2" });
  const removing = runRemoteCommand({ verb: "remove", target: "box" }, socket, terminal(["y", "y"]));
  await expect(removing).rejects.toThrow("`desk remote remove box` forgets it here without logging in.");

  const shown = terminal(["y", "y"]);
  await runRemoteCommand({ verb: "remove", target: "box" }, socket, shown);
  expect(shown.text()).toContain("Forget the machine here\n  The box answers with a different host key than the one you trusted");
  expect(shown.lines.at(-1)).toBe("Done.");
  expect(machines.list()).toEqual([]);
});

test("remove walks its steps and forgets the machine; one never trusted is forgotten at once", async () => {
  await walkAdd(machines);
  await expect(runRemoteCommand({ verb: "add", target: "alice@box" }, socket, terminal())).rejects.toThrow("alice@box is already set up as box; `desk remote open box` opens it");
  const shown = terminal(["y", "y", "y", "s", "y"]);
  await runRemoteCommand({ verb: "remove", target: "box" }, socket, shown);
  expect(shown.text()).toContain("  $ ssh alice@box rm -rf .desk");
  expect(ranOnBox()).not.toContain("rm -rf .desk");
  expect(shown.lines.at(-1)).toBe("Done.");
  expect(machines.list()).toEqual([]);

  await machines.add("bob@other");
  const forgotten = terminal();
  await runRemoteCommand({ verb: "remove", target: "other" }, socket, forgotten);
  expect(forgotten.lines).toEqual(["Forgot other."]);
});
