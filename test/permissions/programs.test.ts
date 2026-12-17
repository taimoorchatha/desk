import { expect, test } from "bun:test";
import { programsOf } from "../../src/permissions/programs.ts";

// The words of a plain command that run as programs, in order.
function programs(command: string): string[] {
  const words = command.split(" ");
  return programsOf(words).map((at) => words[at]!);
}

test("the command word comes after settings and the shell's own words", () => {
  expect(programs("X=1 Y=2 make -j4")).toEqual(["make"]);
  expect(programs("then ! rm x")).toEqual(["rm"]);
  expect(programs("while true")).toEqual(["true"]);
  expect(programs("X=1")).toEqual([]);
  expect(programs("echo rm -rf x")).toEqual(["echo"]);
});

test("a wrapper runs the word after its options, their values, its settings and its operands", () => {
  expect(programs("sudo -u bob -E env -i X=1 nice -n 5 rm -rf x")).toEqual(["sudo", "env", "nice", "rm"]);
  expect(programs("timeout -s KILL 5s xargs -I {} -0 rm {}")).toEqual(["timeout", "xargs", "rm"]);
  expect(programs("/usr/bin/time -p /bin/rm x")).toEqual(["/usr/bin/time", "/bin/rm"]);
  // A value glued to its option, or to the end of a bundle, takes no word of its own.
  expect(programs("sudo -ubob rm")).toEqual(["sudo", "rm"]);
  expect(programs("sudo -Eu bob rm")).toEqual(["sudo", "rm"]);
  expect(programs("nice -n5 rm")).toEqual(["nice", "rm"]);
  expect(programs("sudo -- -x")).toEqual(["sudo", "-x"]);
});

test("a wrapper with nothing after it, or asked only where a program is, runs nothing more", () => {
  expect(programs("command -v rm")).toEqual(["command"]);
  expect(programs("command rm")).toEqual(["command", "rm"]);
  expect(programs("nice")).toEqual(["nice"]);
  expect(programs("timeout 5")).toEqual(["timeout"]);
  expect(programs("sudo -u")).toEqual(["sudo"]);
  expect(programs("toString rm")).toEqual(["toString"]);
});

test("bash's `X+=1` is a setting, and behind env so are a lone `-`, any word holding `=`, and -S's value is the command", () => {
  expect(programs("X+=1 make")).toEqual(["make"]);
  expect(programs("env - make")).toEqual(["env", "make"]);
  expect(programs("env a-b=1 1=1 ./x=1 make")).toEqual(["env", "make"]);
  expect(programs("env -- X=1 make")).toEqual(["env", "make"]);
  expect(programs("env -S make -j4")).toEqual(["env", "make"]);
});
