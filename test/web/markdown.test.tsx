import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../../src/web/markdown.tsx";

const html = (text: string) => renderToStaticMarkup(<Markdown text={text} />);

test("<script> renders as text, not as an element", () => {
  const out = html("hi <script>alert(1)</script>");
  expect(out).not.toContain("<script");
  expect(out).toContain("&lt;script&gt;");
});

test("block HTML renders as text", () => {
  const out = html('<div onclick="x()">hi</div>\n\n<img src=x onerror=alert(1)>');
  expect(out).not.toContain("<div onclick");
  expect(out).not.toContain("<img");
  expect(out).toContain("&lt;img src=x onerror=alert(1)&gt;");
});

test("javascript: links are dropped but their text stays", () => {
  const out = html("[click](javascript:alert(1)) and [data](data:text/html,x)");
  expect(out).not.toContain("<a");
  expect(out).not.toContain("javascript:");
  expect(out).toContain("click");
});

test("http(s) links get noopener noreferrer", () => {
  const out = html("[docs](https://example.com/a)");
  expect(out).toBe(
    '<div class="markdown"><p><a href="https://example.com/a" target="_blank" rel="noopener noreferrer">docs</a></p></div>',
  );
});

test("images become links and are never loaded", () => {
  const out = html("![chart](https://example.com/c.png)");
  expect(out).not.toContain("<img");
  expect(out).toContain('<a href="https://example.com/c.png"');
});

test("an unclosed code fence renders as code while streaming", () => {
  const out = html("Here:\n\n```ts\nconst a = 1;\n<b>");
  expect(out).toContain('<pre><code class="language-ts">const a = 1;\n&lt;b&gt;</code></pre>');
});

test("common markdown maps to the right elements", () => {
  const out = html("# Title\n\n**bold** *em* ~~gone~~ `code`\n\n1. one\n2. two\n\n- [x] done\n\n> quote");
  expect(out).toContain("<h1>Title</h1>");
  expect(out).toContain("<strong>bold</strong>");
  expect(out).toContain("<em>em</em>");
  expect(out).toContain("<del>gone</del>");
  expect(out).toContain("<code>code</code>");
  expect(out).toContain('<ol start="1"><li>');
  expect(out).toContain('<input type="checkbox" disabled="" checked=""/>');
  expect(out).toContain("<blockquote>");
});

test("tables keep their alignment", () => {
  const out = html("| a | b |\n|:-|-:|\n| 1 | 2 |");
  expect(out).toContain('<th style="text-align:left">a</th>');
  expect(out).toContain('<td style="text-align:right">2</td>');
});
