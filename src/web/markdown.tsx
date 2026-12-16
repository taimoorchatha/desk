// Model output is untrusted, so markdown never becomes an HTML string. Tokens
// from marked's lexer are mapped to React elements, and React escapes all
// text. Raw HTML in the source shows up as plain text.
import { marked, type Token, type Tokens } from "marked";
import type { JSX, ReactNode } from "react";

export function Markdown(props: { text: string }): JSX.Element {
  return <div className="markdown">{renderBlocks(marked.lexer(props.text))}</div>;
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
      return (
        <pre key={key}>
          <code className={token.lang ? `language-${token.lang}` : undefined}>{token.text}</code>
        </pre>
      );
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
      return <span key={key}>{token.tokens ? renderInline(token.tokens) : token.text}</span>;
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
      const href = safeHref(token.href);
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
      const href = safeHref(token.href);
      const label = token.text || "image";
      if (!href) return <span key={key}>{label}</span>;
      return <a key={key} href={href} target="_blank" rel="noopener noreferrer">{label}</a>;
    }
    case "text":
      return token.tokens ? <span key={key}>{renderInline(token.tokens)}</span> : token.text;
    case "escape":
    case "html":
      return token.text;
    default:
      return token.raw;
  }
}
