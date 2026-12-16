// Model output is untrusted, so markdown never becomes an HTML string. Tokens
// from marked's lexer are mapped to React elements, and React escapes all
// text. Raw HTML in the source shows up as plain text.
import { marked, type Token, type Tokens } from "marked";
import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import "./markdown.css";

// A finished reply's text never changes, so it is lexed once, not on every
// render of the chat around it.
export const Markdown = memo(function Markdown(props: { text: string }) {
  const tokens = useMemo(() => marked.lexer(props.text), [props.text]);
  return <div className="markdown">{renderBlocks(tokens)}</div>;
});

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

export function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  // The timer is cleared on unmount, so a closed reply never sets state late.
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copy() {
    await navigator.clipboard.writeText(text);
    setCopied(true);
  }
  return <button className="copy" onClick={copy}>{copied ? "Copied" : "Copy"}</button>;
}

// No syntax highlighting: that would need a dependency.
function CodeBlock({ lang, code }: { lang: string; code: string }) {
  return (
    <div className="code-block">
      <div className="code-bar">
        <span>{lang}</span>
        <CopyButton text={code} />
      </div>
      <pre>
        <code className={lang ? `language-${lang}` : undefined}>{code}</code>
      </pre>
    </div>
  );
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
      return <CodeBlock key={key} lang={token.lang ?? ""} code={token.text} />;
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
