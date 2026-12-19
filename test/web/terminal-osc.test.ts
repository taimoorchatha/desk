// What a program's output may make the page do (docs/spec/terminal.md,
// decision 8, TMK): titles and directories as plain text, links only on the
// owner's http(s) click, a clipboard write only as a request to ask about.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { cleanText, openLink, outputOptions, parseCopyRequest, parseCwd, watchOutput, webLinksArgs, type OutputHooks } from "../../src/web/packages/terminal/osc.ts";

const opened: unknown[][] = [];
beforeEach(() => {
  opened.length = 0;
  Object.assign(globalThis as any, { window: { open: (...args: unknown[]) => void opened.push(args) } });
});
afterEach(() => void delete (globalThis as any).window);

test("a title is cut to 100 characters and shows controls, bidi and zero-width characters", () => {
  expect(cleanText("vim ~/app", 100)).toBe("vim ~/app");
  expect(cleanText("a".repeat(150), 100)).toBe("a".repeat(100));
  expect(cleanText("pay\u202Eevil\u200B\u0007", 100)).toBe("pay[U+202E]evil[U+200B][U+0007]");
  expect(cleanText("two\nlines\tand tab", 100)).toBe("two lines and tab");
  // Cut before escaping, so an escape is never cut in half.
  expect(cleanText("\u202E".repeat(3), 2)).toBe("[U+202E][U+202E]");
  // A character outside the first plane counts once.
  expect(cleanText("😀".repeat(101), 100)).toBe("😀".repeat(100));
});

test("a link opens only on Cmd+click on a Mac or Ctrl+click elsewhere, only for http and https, without an opener", () => {
  openLink({ metaKey: false, ctrlKey: false }, "https://example.com", true);
  openLink({ metaKey: false, ctrlKey: true }, "https://example.com", true);
  expect(opened).toEqual([]);

  openLink({ metaKey: true, ctrlKey: false }, "https://example.com/a?b=1", true);
  expect(opened).toEqual([["https://example.com/a?b=1", "_blank", "noopener,noreferrer"]]);
  openLink({ metaKey: false, ctrlKey: true }, "http://example.com/", false);
  expect(opened).toHaveLength(2);

  opened.length = 0;
  for (const uri of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,<b>x</b>", "ssh://host", "vbscript:x", "not a url", ""]) {
    openLink({ metaKey: true, ctrlKey: true }, uri, true);
    openLink({ metaKey: true, ctrlKey: true }, uri, false);
  }
  expect(opened).toEqual([]);
});

function hooksOf(log: string[]): OutputHooks {
  return {
    title: (text) => log.push(`title ${text}`),
    cwd: (path) => log.push(`cwd ${path}`),
    bell: () => log.push("bell"),
    copyRequest: (text) => log.push(`copy ${text}`),
    linkHover: (address) => log.push(`hover ${address}`),
  };
}

test("the options keep every window report off and allow only http(s) links, showing the real address on hover", () => {
  const log: string[] = [];
  const options = outputOptions(hooksOf(log));
  expect(options.windowOptions).toEqual({});
  expect(options.linkHandler.allowNonHttpProtocols).toBe(false);

  options.linkHandler.hover({} as MouseEvent, "https://Example.com:443/x");
  options.linkHandler.hover({} as MouseEvent, "javascript:alert(1)");
  options.linkHandler.leave();
  expect(log).toEqual(["hover https://example.com/x", "hover null", "hover null"]);

  // Plain https:// text goes through the same rules.
  log.length = 0;
  const [open, hooks] = webLinksArgs(hooksOf(log));
  hooks.hover({} as MouseEvent, "http://a.test/");
  open({ metaKey: false, ctrlKey: true } as MouseEvent, "http://a.test/");
  expect(log).toEqual(["hover http://a.test/"]);
});

test("OSC 7 gives the directory as text; anything but a file address is ignored", () => {
  expect(parseCwd("file://laptop/Users/me/my%20app")).toBe("/Users/me/my app");
  expect(parseCwd("file:///tmp/%E2%98%83")).toBe("/tmp/☃");
  expect(parseCwd("file:///tmp/a%0Ab")).toBe("/tmp/a b");
  expect(parseCwd("file:///tmp/%1Bx")).toBe("/tmp/[U+001B]x");
  expect(parseCwd("file:///tmp/%E0%A4%A")).toBeNull();
  expect(parseCwd("https://example.com/x")).toBeNull();
  expect(parseCwd("/just/a/path")).toBeNull();
});

test("OSC 52 is a request to write; a read, a clear, bad data and over 1 MB are dropped", () => {
  expect(parseCopyRequest(`c;${btoa("hello")}`)).toBe("hello");
  expect(parseCopyRequest(`;${btoa("no selection")}`)).toBe("no selection");
  const unicode = Buffer.from("héllo ☃").toString("base64");
  expect(parseCopyRequest(`c;${unicode}`)).toBe("héllo ☃");

  expect(parseCopyRequest("c;?")).toBeNull();
  expect(parseCopyRequest("c;")).toBeNull();
  expect(parseCopyRequest("c")).toBeNull();
  expect(parseCopyRequest("c;!!not base64!!")).toBeNull();
  const limit = 1 << 20;
  expect(parseCopyRequest(`c;${Buffer.alloc(limit, "a").toString("base64")}`)).toHaveLength(limit);
  expect(parseCopyRequest(`c;${Buffer.alloc(limit + 1, "a").toString("base64")}`)).toBeNull();
  expect(parseCopyRequest(`c;${"A".repeat(limit * 2)}`)).toBeNull();
});

test("watchOutput hands titles, the bell, the directory and clipboard requests to the page, and only those", () => {
  const log: string[] = [];
  const osc = new Map<number, (data: string) => boolean>();
  let title = (_text: string) => {};
  let bell = () => {};
  const disposed: string[] = [];
  const subscription = (name: string) => ({ dispose: () => void disposed.push(name) });
  const term = {
    onTitleChange: (handler: typeof title) => ((title = handler), subscription("title")),
    onBell: (handler: typeof bell) => ((bell = handler), subscription("bell")),
    parser: { registerOscHandler: (ident: number, handler: (data: string) => boolean) => (osc.set(ident, handler), subscription(`osc${ident}`)) },
  };
  const stop = watchOutput(term as any, hooksOf(log));
  // Only OSC 7 and 52 are taken: notifications (9, 777), images (1337), marks (133, 7501) and the rest are left to be ignored.
  expect([...osc.keys()].sort()).toEqual([52, 7]);

  title("build \u202E done");
  bell();
  expect(osc.get(7)!("file:///work")).toBe(true);
  expect(osc.get(52)!(`c;${btoa("hi")}`)).toBe(true);
  // Bad data is still taken (so nothing else acts on it) but asks nothing.
  expect(osc.get(52)!("c;?")).toBe(true);
  expect(osc.get(7)!("nonsense")).toBe(true);
  expect(log).toEqual(["title build [U+202E] done", "bell", "cwd /work", "copy hi"]);

  stop();
  expect(disposed.sort()).toEqual(["bell", "osc52", "osc7", "title"]);
});
