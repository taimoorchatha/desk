import { expect, test } from "bun:test";
import { newUploadName, setupPlan, type BoxStatus, type Facts } from "../../src/machines/plan.ts";

const UPLOAD = ".desk-upload-0123456789abcdef";
const base: Facts = { dest: "alice@box", port: 14151, laptopPort: 4141, otherPorts: [14152], upload: UPLOAD };
const service = (port: number): BoxStatus => ({ installed: true, running: true, port, version: "0.1.0", linger: true });

const ids = (facts: Facts) => setupPlan("add", facts).map((step) => step.id);
const stepOf = (facts: Facts, id: string) => setupPlan("add", facts).find((step) => step.id === id)!;

const factVariants: Facts[] = [];
const founds: Facts["found"][] = [
  undefined,
  { desk: ".local/bin/desk", version: "0.1.0", status: null },
  { desk: "desk", version: "0.0.9", status: service(4141) },
  { desk: "desk", version: "0.1.0", status: service(14160) },
];
const releases: Facts["release"][] = [
  undefined,
  { file: "/x/desk", sha256: "a".repeat(64), source: "self" },
  { kind: "you-run", commands: [["bun", "run", "build", "linux-arm64"]], why: "build it in /some path/with spaces" },
  { kind: "you-run", commands: [], why: "put it in ~/.desk/releases/0.1.0/" },
];
for (const dest of ["box", "alice@box", "a_b.c@host-1.example.com"])
  for (const os of [undefined, "Linux", "Darwin"] as const)
    for (const user of [undefined, "alice"])
      for (const found of founds)
        for (const sandbox of [undefined, true, false])
          for (const linger of [undefined, true, false])
            for (const release of releases)
              factVariants.push({ ...base, dest, os, arch: os ? "aarch64" : undefined, user, found, sandbox, linger, release });

test("every word of every command in every plan stays inside the safe characters", () => {
  const unsafe: string[] = [];
  for (const facts of factVariants) {
    const steps = [...setupPlan("add", facts), ...setupPlan("update", facts), ...setupPlan("remove", facts)];
    for (const step of steps) {
      for (const word of step.commands.flat()) if (!/^[A-Za-z0-9._/:=@+,-]+$/.test(word)) unsafe.push(`${step.id}: ${word}`);
    }
  }
  expect(factVariants.length).toBeGreaterThan(2000);
  expect(unsafe).toEqual([]);
});

test("the upload's temporary name is 16 hex characters from crypto", () => {
  const first = newUploadName();
  expect(first).toMatch(/^\.desk-upload-[0-9a-f]{16}$/);
  expect(newUploadName()).not.toBe(first);
});

test("a fresh Linux box gets every step, with the upload checked by sha256sum", () => {
  const facts: Facts = { ...base, os: "Linux", arch: "x86_64", user: "alice" };
  expect(ids(facts)).toEqual(["config", "host-key", "login", "read", "sandbox", "linger", "release", "upload", "check", "service", "doctor", "tunnel", "open"]);
  expect(stepOf(facts, "upload").commands[1]).toEqual(["ssh", "alice@box", "dd", `of=.local/bin/${UPLOAD}`, "bs=1048576"]);
  expect(stepOf(facts, "check").commands).toEqual([
    ["ssh", "alice@box", "sha256sum", `.local/bin/${UPLOAD}`],
    ["ssh", "alice@box", "chmod", "755", `.local/bin/${UPLOAD}`],
    ["ssh", "alice@box", "mv", "-f", `.local/bin/${UPLOAD}`, ".local/bin/desk"],
  ]);
  expect(stepOf(facts, "service").commands).toEqual([["ssh", "alice@box", ".local/bin/desk", "service", "install", "--port", "14151"]]);
  expect(stepOf(facts, "tunnel").commands).toEqual([["ssh", "-L", "127.0.0.1:14151:127.0.0.1:14151", "alice@box", "cat"]]);
});

test("a Mac skips the sandbox and linger steps and checks with shasum -a 256", () => {
  const facts: Facts = { ...base, os: "Darwin", arch: "arm64" };
  expect(ids(facts)).not.toContain("sandbox");
  expect(ids(facts)).not.toContain("linger");
  expect(stepOf(facts, "check").commands[0]).toEqual(["ssh", "alice@box", "shasum", "-a", "256", `.local/bin/${UPLOAD}`]);
});

test("the root steps are lines for you to run, never desk", () => {
  const facts: Facts = { ...base, os: "Linux", user: "alice", sandbox: false, linger: false };
  const sandbox = stepOf(facts, "sandbox");
  expect(sandbox.kind).toBe("you-run");
  expect(sandbox.commands).toEqual([["ssh", "-t", "alice@box", "sudo", "apt-get", "install", "-y", "bubblewrap"]]);
  expect(sandbox.why).toContain("otherwise install bubblewrap with your package manager");
  expect(stepOf(facts, "linger")).toMatchObject({ kind: "you-run", commands: [["ssh", "-t", "alice@box", "sudo", "loginctl", "enable-linger", "alice"]] });
});

test("a missing release makes the release step yours to run", () => {
  const release = { kind: "you-run" as const, commands: [["bun", "run", "build", "linux-x64"]], why: "build it" };
  expect(stepOf({ ...base, release }, "release")).toEqual({ id: "release", title: "Find the desk binary", ...release });
});

test("a desk on 4141 when this laptop also uses 4141 adds a service step on the free port", () => {
  const facts: Facts = { ...base, os: "Linux", found: { desk: "desk", version: "0.1.0", status: service(4141) } };
  expect(ids(facts)).toEqual(["config", "host-key", "login", "read", "sandbox", "linger", "service", "doctor", "tunnel", "open"]);
  expect(stepOf(facts, "service").commands).toEqual([["ssh", "alice@box", "desk", "service", "install", "--port", "14151"]]);
  expect(stepOf(facts, "tunnel").commands[0]).toContain("127.0.0.1:14151:127.0.0.1:14151");
});

test("a desk on another machine's port, or not a service, also gets the service step", () => {
  const onOther: Facts = { ...base, found: { desk: "desk", version: "0.1.0", status: service(14152) } };
  const byHand: Facts = { ...base, found: { desk: ".local/bin/desk", version: "0.1.0", status: null } };
  expect(ids(onOther)).toContain("service");
  expect(ids(byHand)).toContain("service");
  expect(ids(byHand)).not.toContain("upload");
});

test("an existing service on a free port goes straight to the tunnel on its own port", () => {
  const facts: Facts = { ...base, os: "Darwin", found: { desk: "desk", version: "0.1.0", status: service(14160) } };
  expect(ids(facts)).toEqual(["config", "host-key", "login", "read", "doctor", "tunnel", "open"]);
  expect(stepOf(facts, "tunnel").commands).toEqual([["ssh", "-L", "127.0.0.1:14160:127.0.0.1:14160", "alice@box", "cat"]]);
  expect(stepOf(facts, "open").commands).toEqual([["ssh", "alice@box", "desk", "link"]]);
});

test("a running service that names no port gets the service step, and the tunnel uses the free port", () => {
  const facts: Facts = { ...base, os: "Darwin", found: { desk: "desk", version: "0.1.0", status: { ...service(14160), port: null } } };
  expect(ids(facts)).toEqual(["config", "host-key", "login", "read", "service", "doctor", "tunnel", "open"]);
  expect(stepOf(facts, "tunnel").commands).toEqual([["ssh", "-L", "127.0.0.1:14151:127.0.0.1:14151", "alice@box", "cat"]]);
});

test("update is release, upload, check, service and doctor", () => {
  const facts: Facts = { ...base, os: "Linux", arch: "x86_64" };
  expect(setupPlan("update", facts).map((step) => step.id)).toEqual(["release", "upload", "check", "service", "doctor"]);
  expect(setupPlan("update", facts).find((step) => step.id === "service")!.commands).toEqual([["ssh", "alice@box", ".local/bin/desk", "service", "install", "--port", "14151"]]);
});

test("remove offers to delete the data only as its own step, Skip by default", () => {
  const steps = setupPlan("remove", base);
  expect(steps.map((step) => step.id)).toEqual(["tunnel-stop", "uninstall", "rm-binary", "rm-data", "leftovers"]);
  expect(steps.find((step) => step.id === "rm-binary")!.commands).toEqual([["ssh", "alice@box", "rm", "-f", ".local/bin/desk"]]);
  const data = steps.find((step) => step.id === "rm-data")!;
  expect(data).toMatchObject({ defaultSkip: true, commands: [["ssh", "alice@box", "rm", "-rf", ".desk"]] });
  expect(data.why).toContain("gone for good");
});

test("a remove of a box whose key changed has no step that asks the box anything", () => {
  const steps = setupPlan("remove", { ...base, keyChanged: true });
  expect(steps.map((step) => [step.id, step.commands])).toEqual([["tunnel-stop", []], ["leftovers", []]]);
  expect(steps[1]!.title).toBe("Forget the machine here");
});
