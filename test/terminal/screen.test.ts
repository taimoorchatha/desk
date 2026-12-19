import { expect, test } from "bun:test";
import { buildResync, Screen } from "../../src/terminal/screen.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);

// Feeding one byte at a time is the worst case for a sequence split across chunks.
const feedByByte = (screen: Screen, data: string) => {
  for (const byte of bytes(data)) screen.write(new Uint8Array([byte]));
};

test("the ring keeps what was written and reads it back from any offset", () => {
  const screen = new Screen(100);
  screen.write(bytes("hello "));
  screen.write(bytes("world"));
  expect(screen.start).toBe(0);
  expect(screen.end).toBe(11);
  expect(text(screen.read(0, 100))).toBe("hello world");
  expect(text(screen.read(6, 3))).toBe("wor");
});

test("the ring drops the oldest bytes and keeps absolute offsets across the wrap", () => {
  const screen = new Screen(10);
  screen.write(bytes("0123456789"));
  screen.write(bytes("abcd"));
  expect(screen.start).toBe(4);
  expect(screen.end).toBe(14);
  expect(text(screen.read(4, 100))).toBe("456789abcd");
  expect(text(screen.read(8, 4))).toBe("89ab");
});

test("a chunk bigger than the ring leaves its last bytes, and the scan still sees all of it", () => {
  const screen = new Screen(8);
  screen.write(bytes("\x1b[?2004h" + "x".repeat(20)));
  expect(screen.end).toBe(28);
  expect(text(screen.read(0, 100))).toBe("x".repeat(8));
  expect(screen.modes.has(2004)).toBe(true);
});

test("modes are tracked on set and reset, with several in one sequence", () => {
  const screen = new Screen(1000);
  screen.write(bytes("\x1b[?1h\x1b[?2004;1006;1000h\x1b[?25l"));
  expect([...screen.modes].sort((a, b) => a - b)).toEqual([1, 1006, 2004]);
  expect(screen.mouse).toBe(1000);
  screen.write(bytes("\x1b[?1l"));
  expect([...screen.modes].sort((a, b) => a - b)).toEqual([1006, 2004]);
});

test("mouse reporting is one protocol: the last one set wins, any reset turns it off", () => {
  const screen = new Screen(1000);
  screen.write(bytes("\x1b[?1000h\x1b[?1002h"));
  expect(screen.mouse).toBe(1002);
  screen.write(bytes("\x1b[?1000l"));
  expect(screen.mouse).toBe(0);
  screen.write(bytes("\x1b[?1003h\x1bc"));
  expect(screen.mouse).toBe(0);
});

test("a mode sequence split at every byte is still seen", () => {
  const screen = new Screen(1000);
  feedByByte(screen, "ab\x1b[?1002;1004hcd");
  expect(screen.mouse).toBe(1002);
  expect(screen.modes.has(1004)).toBe(true);
});

test("sequences that are not private mode changes change nothing", () => {
  const screen = new Screen(1000);
  screen.write(bytes("\x1b[1h\x1b[?2004;\x1b[31m\x1b[?7h\x1b[?99999h\x1b[?" + "1;".repeat(100) + "2004h"));
  expect([...screen.modes]).toEqual([25]);
});

test("the title is the last OSC 0 or 2, ended by BEL or by ESC backslash", () => {
  const screen = new Screen(1000);
  screen.write(bytes("\x1b]0;first\x07"));
  expect(screen.title).toBe("first");
  screen.write(bytes("\x1b]2;second\x1b\\"));
  expect(screen.title).toBe("second");
  screen.write(bytes("\x1b]1;icon only\x07\x1b]7;file:///tmp\x07"));
  expect(screen.title).toBe("second");
});

test("a title split at every byte is found, and kept to 100 characters", () => {
  const screen = new Screen(1000);
  feedByByte(screen, "\x1b]2;" + "é".repeat(150) + "\x07");
  expect(screen.title).toBe("é".repeat(100));
});

test("an unterminated title is bounded and a cancelled one is not used", () => {
  const screen = new Screen(1000);
  screen.write(bytes("\x1b]0;" + "x".repeat(100000)));
  expect(screen.title).toBe("");
  screen.write(bytes("\x18\x1b]0;cut\x1a\x07"));
  expect(screen.title).toBe("");
  screen.write(bytes("\x1b]0;ok\x07"));
  expect(screen.title).toBe("ok");
});

test("an escape inside a title starts a new sequence", () => {
  const screen = new Screen(1000);
  screen.write(bytes("\x1b]0;lost\x1b[?2004h"));
  expect(screen.title).toBe("");
  expect(screen.modes.has(2004)).toBe(true);
});

test("alternate-screen stretches are recorded with the offsets of their whole sequences", () => {
  const screen = new Screen(1000);
  screen.write(bytes("shell\n"));
  screen.write(bytes("\x1b[?1049hTUI\x1b[?1049l"));
  expect(screen.inAlternateScreen).toBe(false);
  expect(screen.stretches).toEqual([{ start: 6, end: 6 + 8 + 3 + 8 }]);
  screen.write(bytes("\x1b[?47h"));
  expect(screen.inAlternateScreen).toBe(true);
  expect(screen.stretches[1]).toEqual({ start: 25, end: null });
});

test("a stretch split across chunks, entered by 1047 and left by 1049, is one stretch", () => {
  const screen = new Screen(1000);
  feedByByte(screen, "a\x1b[?1047hxx\x1b[?1049lb");
  expect(screen.stretches).toEqual([{ start: 1, end: 1 + 8 + 2 + 8 }]);
});

test("a stretch is forgotten once the ring has moved past it, but an open one is kept", () => {
  const screen = new Screen(40);
  screen.write(bytes("\x1b[?1049hxx\x1b[?1049l"));
  screen.write(bytes("y".repeat(40)));
  expect(screen.stretches).toEqual([]);
  screen.write(bytes("\x1b[?1049h" + "z".repeat(100)));
  expect(screen.stretches).toEqual([{ start: 40 + 18, end: null }]);
});

test("a full reset (ESC c) clears the modes and leaves the alternate screen", () => {
  const screen = new Screen(1000);
  screen.write(bytes("\x1b[?1049h\x1b[?1h\x1b[?25l\x1b[?2004h\x1bc"));
  expect(screen.inAlternateScreen).toBe(false);
  expect([...screen.modes]).toEqual([25]);
  expect(screen.stretches[0]!.end).toBe(screen.end);
});

const allModesOff = "\x1b[?1000l\x1b[?1l\x1b[?25l\x1b[?1004l\x1b[?1006l\x1b[?2004l";

test("a resync resets, replays the ring and sets every tracked mode explicitly", () => {
  const screen = new Screen(1000);
  screen.write(bytes("one\ntwo\n\x1b[?1h\x1b[?2004h"));
  const resync = text(buildResync(screen));
  expect(resync.startsWith("\x1bcone\ntwo\n\x1b[?1h\x1b[?2004h")).toBe(true);
  expect(resync.endsWith("\x1b[?1000l\x1b[?1h\x1b[?25h\x1b[?1004l\x1b[?1006l\x1b[?2004h")).toBe(true);
});

test("a resync of an empty terminal is a reset and the default modes", () => {
  expect(text(buildResync(new Screen(100)))).toBe("\x1bc" + allModesOff.replace("?25l", "?25h"));
});

test("a resync starts at the ring's first line break once the ring has wrapped", () => {
  const screen = new Screen(20);
  screen.write(bytes("abcdefgh\nijklmnop\nqrst"));
  expect(text(buildResync(screen)).startsWith("\x1bcijklmnop\nqrst\x1b[?1000l")).toBe(true);
  const noBreak = new Screen(5);
  noBreak.write(bytes("abcdefghij"));
  expect(text(buildResync(noBreak)).startsWith("\x1bc\x1b[?1000l")).toBe(true);
});

test("a resync leaves out every alternate-screen stretch and does not enter it when the program has left", () => {
  const screen = new Screen(1000);
  screen.write(bytes("$ vim\n\x1b[?1049hTUI DRAWING\x1b[?1049l$ ls\n\x1b[?47hmore\x1b[?47l$ "));
  const resync = text(buildResync(screen));
  expect(resync.startsWith("\x1bc$ vim\n$ ls\n$ \x1b[?1000l")).toBe(true);
  expect(resync).not.toContain("TUI");
  expect(resync).not.toContain("1049");
});

test("a resync while a program is in the alternate screen ends by switching to it", () => {
  const screen = new Screen(1000);
  screen.write(bytes("$ top\n\x1b[?1049h\x1b[?25lscreen\x1b[?1000h"));
  const resync = text(buildResync(screen));
  expect(resync.startsWith("\x1bc$ top\n\x1b[?1000l")).toBe(true);
  expect(resync.endsWith("\x1b[?1000l\x1b[?1000h\x1b[?1l\x1b[?25l\x1b[?1004l\x1b[?1006l\x1b[?2004l\x1b[?1049h")).toBe(true);
  expect(resync).not.toContain("screen");
  expect(screen.inAlternateScreen).toBe(true);
});

test("a resync after the ring overran an alternate screen skips what is left of it", () => {
  const screen = new Screen(40);
  screen.write(bytes("x\x1b[?1049h" + "t".repeat(30) + "\x1b[?1049lback\nnext\n"));
  expect(text(buildResync(screen)).startsWith("\x1bcback\nnext\n\x1b[?1000l")).toBe(true);
});

test("an unterminated escape sequence cannot grow memory, and the next real one is still seen", () => {
  const screen = new Screen(1000);
  screen.write(bytes("\x1b[" + "1\n".repeat(500000)));
  expect(screen["csiParams"].length).toBeLessThanOrEqual(64);
  screen.write(bytes("\x1b[?2004h"));
  expect(screen.modes.has(2004)).toBe(true);
});

test("a resync sets the mouse protocol in use and never resets it afterwards", () => {
  const screen = new Screen(1000);
  screen.write(bytes("\x1b[?1000h\x1b[?1002h\x1b[?1006h"));
  const modeBlock = "\x1b[?1000l\x1b[?1002h\x1b[?1l\x1b[?25h\x1b[?1004l\x1b[?1006h\x1b[?2004l";
  expect(text(buildResync(screen)).endsWith(modeBlock)).toBe(true);
});

// A page attaches after `before`; it then gets the resync, then live bytes from resumeAt on.
const attachThenContinue = (before: string, after: string) => {
  const screen = new Screen(1000);
  screen.write(bytes(before));
  const resync = text(buildResync(screen));
  const live = text(screen.read(screen.resumeAt, 1000));
  screen.write(bytes(after));
  return { screen, resync, live: live + after };
};

test("resumeAt is the end of the output unless the last chunk stopped inside an escape sequence", () => {
  const screen = new Screen(1000);
  screen.write(bytes("ab\x1b[?2004h\x1b]0;title\x07cd"));
  expect(screen.resumeAt).toBe(screen.end);
  screen.write(bytes("\x1b[?20"));
  expect(screen.resumeAt).toBe(screen.end - 5);
});

test("a resync built while ?1049h is split sends the whole sequence live, once", () => {
  const { screen, resync, live } = attachThenContinue("$ vim\r\n\x1b[?104", "9hTUI");
  expect(resync.startsWith("\x1bc$ vim\r\n\x1b[?1000l")).toBe(true);
  expect(resync).not.toContain("1049");
  expect(live).toBe("\x1b[?1049hTUI");
  expect(screen.inAlternateScreen).toBe(true);
});

test("a resync built while ?1049l is split still ends in the alternate screen", () => {
  const { resync, live } = attachThenContinue("$ vim\r\n\x1b[?1049hTUI\x1b[?10", "49l$ ls");
  expect(resync.endsWith("\x1b[?1049h")).toBe(true);
  expect(resync).not.toContain("TUI");
  expect(live).toBe("\x1b[?1049l$ ls");
});

test("a resync built while a colour sequence is split does not print its tail as text", () => {
  const { resync, live } = attachThenContinue("hi\r\n\x1b[38;5;15", "3mthinking");
  expect(resync.startsWith("\x1bchi\r\n\x1b[?1000l")).toBe(true);
  expect(resync).not.toContain("38;5");
  expect(live).toBe("\x1b[38;5;153mthinking");
});
