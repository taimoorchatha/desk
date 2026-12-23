// The names downloads get from text the model wrote: a fence's info string and a chat's title.
import { expect, test } from "bun:test";
import { chatFileName } from "../../src/downloads/chat-markdown.ts";
import { codeFileName } from "../../src/downloads/code-blocks.ts";

test("a fence names its file by a path in it, else by its language", () => {
  expect(codeFileName("ts src/app.ts")).toBe("app.ts");
  expect(codeFileName('tsx title="ui/Button.tsx"')).toBe("Button.tsx");
  expect(codeFileName("js:lib/util.js")).toBe("util.js");
  expect(codeFileName("main.go")).toBe("main.go");
  expect(codeFileName("python")).toBe("code.py");
  expect(codeFileName("TypeScript")).toBe("code.ts");
  expect(codeFileName("c++")).toBe("code.cpp");
  expect(codeFileName("sql")).toBe("code.sql");
  expect(codeFileName("")).toBe("code.txt");
  expect(codeFileName(undefined)).toBe("code.txt");
});

test("a fence can't name a hidden file, a path out of the folder or characters a name can't hold", () => {
  expect(codeFileName("sh ../../.bashrc")).toBe("code.sh");
  expect(codeFileName("sh .env")).toBe("code.sh");
  expect(codeFileName("x a<b>.html")).toBe("code.x");
  expect(codeFileName("<script>")).toBe("code.txt");
  expect(codeFileName("sh C:\\Users\\me\\run.ps1")).toBe("run.ps1");
});

test("a chat's title becomes a plain file name", () => {
  expect(chatFileName("Fix the build")).toBe("Fix the build.md");
  expect(chatFileName("a/b: c?")).toBe("a-b- c-.md");
  expect(chatFileName("..")).toBe("chat.md");
  expect(chatFileName("   ")).toBe("chat.md");
});
