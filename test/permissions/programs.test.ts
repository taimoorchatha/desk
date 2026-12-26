import { expect, test } from "bun:test";
import { programsOf, readPrograms } from "../../src/permissions/programs.ts";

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
  expect(programs("time -p ! rm x")).toEqual(["time", "rm"]);
  expect(programs("time !")).toEqual(["time"]);
  expect(programs("repeat 3 noglob nice +5 rm x")).toEqual(["repeat", "noglob", "nice", "rm"]);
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
  expect(programs("a[1]=x arr[$i]+=y make")).toEqual(["make"]);
  expect(programs("env - make")).toEqual(["env", "make"]);
  expect(programs("env a-b=1 1=1 ./x=1 make")).toEqual(["env", "make"]);
  expect(programs("env -- X=1 make")).toEqual(["env", "make"]);
  expect(programs("env -S make -j4")).toEqual(["env", "make"]);
});

// docs/security/audit.md FC-1: where desk stops being sure what a wrapper runs.
function unsureWord(command: string): string | undefined {
  const words = command.split(" ");
  const { unsureFrom } = readPrograms(words);
  return unsureFrom === -1 ? undefined : words[unsureFrom];
}

test("desk is sure behind known options, and unsure from the word after one it doesn't know", () => {
  expect(unsureWord("sudo --chdir /tmp -E --user=bob nice -n 5 curl x")).toBeUndefined();
  expect(unsureWord("xargs --max-args 1 -0 curl x")).toBeUndefined();
  expect(programs("xargs --max-args 1 curl x")).toEqual(["xargs", "curl"]);
  expect(programs("env --argv0 foo curl x")).toEqual(["env", "curl"]);
  expect(unsureWord("xargs --max-a 1 curl x")).toBe("1");
  expect(unsureWord("sudo -Z v curl x")).toBe("v");
  expect(unsureWord("nice -5 curl x")).toBe("curl");
});

test("desk is unsure after a wrapper it doesn't read, find's -exec and a built program name, but not after find without one", () => {
  expect(unsureWord("script -q /dev/null curl x")).toBe("-q");
  expect(unsureWord("sudo watch curl x")).toBe("curl");
  expect(unsureWord("find . -type f -exec curl {} ;")).toBe("curl");
  expect(unsureWord("find . -name curl")).toBeUndefined();
  expect(unsureWord("grep curl x")).toBeUndefined();
  expect(unsureWord("$E curl x")).toBe("curl");
  expect(unsureWord("sudo `true` curl x")).toBe("curl");
  expect(unsureWord("X=$Y make x")).toBeUndefined();
});
