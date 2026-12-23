// Model output is untrusted, so markdown never becomes an HTML string. Tokens
// from marked's lexer are mapped to React elements, and React escapes all
// text. Raw HTML in the source shows up as plain text.
import { marked, type Token, type Tokens } from "marked";
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { codeTokens } from "../downloads/code-blocks.ts";
import { DownloadButton, downloadPath } from "./download.tsx";
import "./markdown.css";

// Where a reply's code blocks download from: its thread and event, and each
// block's number, counted as desk's download route counts them.
type CodeSource = { thread: string; event: string; numbers: Map<Token, number> };
const CodeSourceContext = createContext<CodeSource | null>(null);

// A finished reply's text never changes, so it is lexed once, not on every
// render of the chat around it. With a thread and an event, its code blocks
// can be downloaded; markdown from anywhere else has nothing to download from.
export const Markdown = memo(function Markdown(props: { text: string; copy?: boolean; thread?: string; event?: string }) {
  const { thread, event } = props;
  const tokens = useMemo(() => marked.lexer(props.text), [props.text]);
  const source = useMemo(() => {
    if (thread === undefined || event === undefined) return null;
    const numbers = new Map<Token, number>(codeTokens(tokens).map((token, i) => [token, i]));
    return { thread, event, numbers };
  }, [tokens, thread, event]);
  return (
    <CodeSourceContext.Provider value={source}>
      <div className="markdown" data-copy={props.copy ? "" : undefined}>{renderBlocks(tokens)}</div>
    </CodeSourceContext.Provider>
  );
});

// The reply being written grows a few characters at a time, and lexing it
// whole on every delta cost more the longer it got. So the blocks before the
// last two keep their tokens and only the rest is lexed again. Two stay open
// because a later line can change the block before it, as when "3." turns out
// to continue the list above. The finished reply replaces this with Markdown,
// lexed whole, so a slip could only last while the reply streams.
export function StreamingMarkdown({ text }: { text: string }) {
  const lexed = useRef<Lexed>({ text: "", tokens: [] });
  const tokens = useMemo(() => {
    lexed.current = lexStreaming(lexed.current, text);
    return lexed.current.tokens;
  }, [text]);
  return <div className="markdown">{tokens.map((token, i) => <Block key={i} token={token} />)}</div>;
}

// A kept block is the same token object, so it doesn't render again.
const Block = memo(function Block({ token }: { token: Token }) {
  return renderBlock(token as Tokens.Generic, 0);
});

export type Lexed = { text: string; tokens: Token[] };

export function lexStreaming(previous: Lexed, text: string): Lexed {
  // marked does this itself, but the kept tokens' lengths must count the same characters.
  const source = text.replace(/\r\n?/g, "\n");
  // marked sometimes adds a newline to a token's raw text when it merges two;
  // then the lengths no longer say where the open blocks start.
  const isExtended = source.startsWith(previous.text) && rawLength(previous.tokens) === previous.text.length;
  if (!isExtended) return { text: source, tokens: marked.lexer(source) };

  let keep = previous.tokens.length;
  let open = 0;
  while (keep > 0 && open < 2) {
    keep -= 1;
    if (previous.tokens[keep]!.type !== "space") open += 1;
  }
  const kept = previous.tokens.slice(0, keep);
  return { text: source, tokens: [...kept, ...marked.lexer(source.slice(rawLength(kept)))] };
}

function rawLength(tokens: Token[]): number {
  let length = 0;
  for (const token of tokens) length += token.raw.length;
  return length;
}

// marked's text tokens still hold entities, meant for an HTML renderer: named
// ones as written, and a decoded `&#38;` escaped back to `&amp;`. React would
// show them literally (#12). This is the short list people and models
// actually write; an unknown name stays as is.
const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
  copy: "©", reg: "®", trade: "™", hellip: "…", mdash: "—", ndash: "–",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»",
  bull: "•", middot: "·", deg: "°", plusmn: "±", times: "×", divide: "÷",
  ne: "≠", le: "≤", ge: "≥", larr: "←", rarr: "→", uarr: "↑", darr: "↓",
  harr: "↔", rArr: "⇒", euro: "€", pound: "£", yen: "¥", cent: "¢", sect: "§", para: "¶",
};

// Turns entity references into the characters they name, as plain text for
// React to escape. Never through innerHTML.
function decodeEntities(text: string): string {
  return text.replace(/&(#\d+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, name: string) => {
    if (!name.startsWith("#")) return NAMED[name] ?? whole;
    const isHex = name[1] === "x" || name[1] === "X";
    const code = isHex ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    const isSurrogate = code >= 0xd800 && code <= 0xdfff;
    const isValid = code > 0 && code <= 0x10ffff && !isSurrogate;
    return isValid ? String.fromCodePoint(code) : "\ufffd";
  });
}

// text: what to copy, or a way to read it from the page at the click, for a
// Copy that takes what is shown.
export function CopyButton({ text, label = "Copy" }: { text: string | ((button: HTMLElement) => string); label?: string }) {
  const [copied, setCopied] = useState(false);
  // The timer is cleared on unmount, so a closed reply never sets state late.
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copy(e: { currentTarget: HTMLElement }) {
    await navigator.clipboard.writeText(typeof text === "string" ? text : text(e.currentTarget));
    setCopied(true);
  }
  return <button className="copy" onClick={copy}>{copied ? "Copied" : label}</button>;
}

// No syntax highlighting: that would need a dependency.
function CodeBlock({ lang, code, token }: { lang: string; code: string; token: Token }) {
  const source = useContext(CodeSourceContext);
  const block = source?.numbers.get(token);
  return (
    <div className="code-block">
      <div className="code-bar">
        <span>{lang}</span>
        <CopyButton text={code} />
        {source && block !== undefined && <DownloadButton path={downloadPath(source.thread, "code", { event: source.event, block: String(block) })} />}
      </div>
      <pre>
        <code className={lang ? `language-${lang}` : undefined}>{code}</code>
      </pre>
    </div>
  );
}

// The model writes a fence's info string, so only a first word that looks
// like a language name reaches the code element's class and the code bar.
const LANGUAGE = /^[\w+#.-]{1,32}$/;
function languageOf(info: string | undefined): string {
  const first = (info ?? "").trim().split(/\s+/)[0] ?? "";
  return LANGUAGE.test(first) ? first : "";
}

function safeHref(href: string): string | null {
  try {
    const url = new URL(href);
    const isWeb = url.protocol === "http:" || url.protocol === "https:";
    return isWeb ? url.href : null;
  } catch {
    return null;
  }
}

function renderBlocks(tokens: Token[]): ReactNode[] {
  return tokens.map((token, i) => renderBlock(token as Tokens.Generic, i));
}

function renderBlock(token: Tokens.Generic, key: number): ReactNode {
  switch (token.type) {
    case "space":
    case "def":
      return null;
    case "heading": {
      const Heading = `h${token.depth}` as "h1";
      return <Heading key={key}>{renderInline(token.tokens)}</Heading>;
    }
    case "paragraph":
      return <p key={key}>{renderInline(token.tokens)}</p>;
    case "code":
      // An unclosed fence while streaming still lexes as code to the end.
      return <CodeBlock key={key} lang={languageOf(token.lang)} code={token.text} token={token} />;
    case "blockquote":
      return <blockquote key={key}>{renderBlocks(token.tokens ?? [])}</blockquote>;
    case "list": {
      const items = (token.items as Tokens.ListItem[]).map((item, i) => (
        <li key={i}>{renderBlocks(item.tokens)}</li>
      ));
      if (!token.ordered) return <ul key={key}>{items}</ul>;
      return <ol key={key} start={token.start === "" ? undefined : token.start}>{items}</ol>;
    }
    case "checkbox":
      return <input key={key} type="checkbox" checked={token.checked} disabled />;
    case "table":
      return renderTable(token as Tokens.Table, key);
    case "hr":
      return <hr key={key} />;
    case "html":
      return <p key={key}>{token.text}</p>;
    case "text":
      return <span key={key}>{token.tokens ? renderInline(token.tokens) : decodeEntities(token.text)}</span>;
    default:
      return <p key={key}>{token.raw}</p>;
  }
}

function renderTable(table: Tokens.Table, key: number): ReactNode {
  const align = (i: number) => table.align[i] ?? undefined;
  return (
    <table key={key}>
      <thead>
        <tr>
          {table.header.map((cell, i) => (
            <th key={i} style={{ textAlign: align(i) }}>{renderInline(cell.tokens)}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {table.rows.map((row, r) => (
          <tr key={r}>
            {row.map((cell, i) => (
              <td key={i} style={{ textAlign: align(i) }}>{renderInline(cell.tokens)}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function renderInline(tokens: Token[] | undefined): ReactNode[] {
  return (tokens ?? []).map((token, i) => renderSpan(token as Tokens.Generic, i));
}

function renderSpan(token: Tokens.Generic, key: number): ReactNode {
  switch (token.type) {
    case "strong":
      return <strong key={key}>{renderInline(token.tokens)}</strong>;
    case "em":
      return <em key={key}>{renderInline(token.tokens)}</em>;
    case "del":
      return <del key={key}>{renderInline(token.tokens)}</del>;
    case "codespan":
      return <code key={key}>{token.text}</code>;
    case "br":
      return <br key={key} />;
    case "link": {
      const href = safeHref(decodeEntities(token.href));
      if (!href) return <span key={key}>{renderInline(token.tokens)}</span>;
      return (
        <a key={key} href={href} target="_blank" rel="noopener noreferrer">
          {renderInline(token.tokens)}
        </a>
      );
    }
    case "image": {
      // Shown as a link, not loaded: fetching a remote image would tell its
      // host that this conversation was read.
      const href = safeHref(decodeEntities(token.href));
      const label = decodeEntities(token.text) || "image";
      if (!href) return <span key={key}>{label}</span>;
      return <a key={key} href={href} target="_blank" rel="noopener noreferrer">{label}</a>;
    }
    case "text":
      return token.tokens ? <span key={key}>{renderInline(token.tokens)}</span> : decodeEntities(token.text);
    case "escape":
    case "html":
      return token.text;
    default:
      return token.raw;
  }
}
