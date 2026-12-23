// A reply's code blocks, numbered in the order the page draws them, and the
// file name each one downloads as. Pure, with no Bun APIs: the page numbers
// the blocks it draws with this, and desk's download route finds the block a
// number names with it, from the same text, so both count alike.
import { marked, type Token, type Tokens } from "marked";

// Every code token, nested ones included (a list item or a quote can hold a
// fence), in document order.
export function codeTokens(tokens: Token[]): Tokens.Code[] {
  const found: Tokens.Code[] = [];
  marked.walkTokens(tokens, (token) => {
    if (token.type === "code") found.push(token as Tokens.Code);
  });
  return found;
}

export function codeBlockOf(text: string, block: number): Tokens.Code | undefined {
  return codeTokens(marked.lexer(text))[block];
}

// The usual extension where a language's name isn't one.
const EXTENSIONS: Record<string, string> = {
  typescript: "ts", javascript: "js", python: "py", ruby: "rb", rust: "rs", golang: "go",
  kotlin: "kt", csharp: "cs", "c#": "cs", "c++": "cpp", shell: "sh", bash: "sh", zsh: "sh",
  console: "sh", markdown: "md", text: "txt", plaintext: "txt", yaml: "yml",
};

// A fence's info string is the model's text, so the name is built from it
// with nothing that could reach outside a plain file name: a path in the fence
// (```ts src/app.ts, ```title="app.ts" or ```app.ts) gives its last part, a
// language gives code.<extension>, and anything else code.txt.
export function codeFileName(info: string | undefined): string {
  const words = (info ?? "").trim().split(/\s+/).filter((word) => word !== "");
  for (const word of words) {
    const value = word.replace(/^\w+=/, "").replace(/^["']|["']$/g, "");
    const last = value.split(/[/\\:]/).at(-1) ?? "";
    const hasExtension = /^[^.].*\.[A-Za-z0-9]{1,10}$/.test(last);
    const isNamed = hasExtension && last.length <= 100 && !/[\u0000-\u001f\u007f"*<>?|]/.test(last);
    if (isNamed) return last;
  }
  const language = (words[0] ?? "").toLowerCase();
  const extension = EXTENSIONS[language] ?? language;
  const isPlainExtension = /^[a-z0-9]{1,10}$/.test(extension);
  return `code.${isPlainExtension ? extension : "txt"}`;
}
