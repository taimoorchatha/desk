import { expect, spyOn, test } from "bun:test";
import { marked } from "marked";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../../src/web/markdown.tsx";
import { installDom } from "./dom.ts";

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

// What a reader sees: tags dropped and React's own escaping undone.
function visible(markup: string): string {
  const text = markup.replace(/<[^>]*>/g, "");
  return text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
}

const RAW = `& < > " '`;
const ENTITIES = "&amp; &lt;b&gt; &quot; &#39; &#38;amp; &copy; &unknown;";
const DECODED = `& <b> " ' &amp; © &unknown;`;

test("each kind of text shows raw characters as typed and entities decoded", () => {
  const kinds = [(s: string) => `# ${s}`, (s: string) => s, (s: string) => `**${s}**`, (s: string) => `_${s}_`,
    (s: string) => `~~${s}~~`, (s: string) => `[${s}](https://x.com)`, (s: string) => `![${s}](https://x.com/i.png)`,
    (s: string) => `- ${s}`, (s: string) => `> ${s}`, (s: string) => `| ${s} |\n|-|\n| ${s} |`];
  for (const kind of kinds) {
    expect(visible(html(kind(RAW)))).toContain(RAW);
    expect(visible(html(kind(ENTITIES)))).toContain(DECODED);
  }
});

test("code keeps entities as written", () => {
  expect(visible(html(`\`${RAW} &amp;\``))).toContain(`${RAW} &amp;`);
  expect(visible(html(`\`\`\`\n${RAW} &amp;\n\`\`\``))).toContain(`${RAW} &amp;`);
});

test("&amp; shows as & but an escaped <b> is still text, never an element", () => {
  const out = html("Tom &amp; Jerry &lt;b&gt;bold&lt;/b&gt;");
  expect(out).toBe("<div class=\"markdown\"><p>Tom &amp; Jerry &lt;b&gt;bold&lt;/b&gt;</p></div>");
});

test("a link's href is decoded once", () => {
  expect(html("[q](https://x.com/?a=1&amp;b=2)")).toContain('href="https://x.com/?a=1&amp;b=2"');
});

test("a memoised Markdown doesn't lex again when the same text renders twice", async () => {
  const lexer = spyOn(marked, "lexer");
  const dom = installDom();
  try {
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.container);
    await act(async () => root.render(<Markdown text="**same**" />));
    await act(async () => root.render(<Markdown text="**same**" />));
    expect(dom.container.textContent).toBe("same");
    expect(lexer).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  } finally {
    dom.uninstall();
    lexer.mockRestore();
  }
});
