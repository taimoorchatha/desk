// desk-agentic: 12 tasks desk writes, measuring turns and time on the kinds
// of change a real session makes (editing.md, "Task sets"). Each prompt says
// what to achieve, not the exact edit; `before` is the fake's exploration.
import { cpSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "./scripts.ts";

const call = (name: string, input: unknown) => ({ text: "", toolCalls: [{ name, input }] });
const lines = (count: number, line: (n: number) => string) => Array.from({ length: count }, (_, i) => `${line(i + 1)}\n`).join("");
// The same text with one exact piece replaced, for the expected side of a task.
const swap = (text: string, from: string, to: string) => text.split(from).join(to);

const repo = join(import.meta.dir, "../..");
const api = "export function fetchUser(id: string) {\n  return { id };\n}\n";
const greet = 'export function greet(name: string) {\n  return `Hello, ${name}`;\n}\n';
const block = "if (ready) {\n  start();\n  log('started');\n}\n";
const long = lines(900, (n) => `export const value${n} = ${n};`);
const tree: Record<string, string> = {};
for (let n = 0; n < 2000; n++) tree[`pkg${n % 20}/mod${n}.ts`] = `export const id${n} = ${n};\n`;
const config = '{\n  "name": "demo",\n  "retries": 3,\n  "timeoutMs": 1000\n}\n';
const table = "| Tool | Owner |\n|---|---|\n| search | Ana |\n| edit | Bo |\n| read | Cy |\n";
const five = lines(40, (n) => `const c${n} = "v${n}";`);
const fiveDone = [5, 12, 20, 31, 38].reduce((text, n) => swap(text, `"v${n}"`, `"w${n}"`), five);

export const agenticTasks: Task[] = [
  {
    id: "type-error",
    prompt: "`bun node_modules/typescript/bin/tsc --noEmit -p .` reports a type error. Fix it.",
    files: { "tsconfig.json": '{ "compilerOptions": { "strict": true, "noEmit": true } }\n', "src/total.ts": 'import { add } from "./add";\nexport const total: number = add("1", 2);\n', "src/add.ts": "export const add = (a: number, b: number) => a + b;\n" },
    expected: { "src/total.ts": 'import { add } from "./add";\nexport const total: number = add(1, 2);\n' },
    before: [call("run_command", { command: "bun node_modules/typescript/bin/tsc --noEmit -p ." })],
    setup: (workspace) => {
      for (const name of ["typescript", "@typescript"]) cpSync(join(repo, "node_modules", name), join(workspace, "node_modules", name), { recursive: true });
    },
  },
  {
    id: "rename-across-files",
    prompt: "Rename the function fetchUser to loadUser everywhere it is used.",
    files: { "src/api.ts": api, "src/a.ts": 'import { fetchUser } from "./api";\nfetchUser("a");\n', "src/b.ts": 'import { fetchUser } from "./api";\nexport const b = fetchUser("b");\n' },
    expected: { "src/api.ts": swap(api, "fetchUser", "loadUser"), "src/a.ts": 'import { loadUser } from "./api";\nloadUser("a");\n', "src/b.ts": 'import { loadUser } from "./api";\nexport const b = loadUser("b");\n' },
    before: [call("search", { pattern: "fetchUser" })],
  },
  {
    id: "add-parameter",
    prompt: "Give greet a second parameter, `greeting: string`, used instead of the fixed Hello, and pass \"Hi\" from every caller.",
    files: { "src/greet.ts": greet, "src/main.ts": 'import { greet } from "./greet";\nconsole.log(greet("Ana"));\nconsole.log(greet("Bo"));\n' },
    expected: { "src/greet.ts": 'export function greet(name: string, greeting: string) {\n  return `${greeting}, ${name}`;\n}\n', "src/main.ts": 'import { greet } from "./greet";\nconsole.log(greet("Ana", "Hi"));\nconsole.log(greet("Bo", "Hi"));\n' },
    before: [call("search", { pattern: "greet\\(" })],
  },
  {
    id: "crlf-file",
    prompt: "In settings.ini, set port to 8080. Keep the file's Windows line endings.",
    files: { "settings.ini": "[server]\r\nhost=localhost\r\nport=80\r\n" },
    expected: { "settings.ini": "[server]\r\nhost=localhost\r\nport=8080\r\n" },
  },
  {
    id: "after-command",
    prompt: "Run `printf 'mode=fast\\n' >> app.conf`, then change retries=3 to retries=5 in app.conf.",
    files: { "app.conf": "name=demo\nretries=3\n" },
    expected: { "app.conf": "name=demo\nretries=5\nmode=fast\n" },
    before: [call("read_file", { path: "app.conf" }), call("run_command", { command: "printf 'mode=fast\\n' >> app.conf" })],
  },
  {
    id: "end-of-long-file",
    prompt: "In values.ts, value895 should be 8950. Change it.",
    files: { "values.ts": long },
    expected: { "values.ts": swap(long, "value895 = 895;", "value895 = 8950;") },
  },
  {
    id: "one-of-two-blocks",
    prompt: "flow.ts has the same if block twice. In the second one only, log 'restarted' instead of 'started'.",
    files: { "flow.ts": `${block}wait();\n${block}` },
    expected: { "flow.ts": `${block}wait();\n${swap(block, "'started'", "'restarted'")}` },
  },
  {
    id: "five-changes",
    prompt: "In consts.ts, change the values of c5, c12, c20, c31 and c38 from v to w (\"v5\" becomes \"w5\").",
    files: { "consts.ts": five },
    expected: { "consts.ts": fiveDone },
  },
  {
    id: "find-in-big-tree",
    prompt: "One module in this project exports id1234. Make it export 4321 instead of 1234.",
    files: tree,
    expected: { "pkg14/mod1234.ts": "export const id1234 = 4321;\n" },
    before: [call("search", { pattern: "id1234" })],
  },
  {
    id: "python-no-server",
    prompt: "In stats.py, mean() divides by len(xs) - 1. It should divide by len(xs).",
    files: { "stats.py": "def mean(xs):\n    return sum(xs) / (len(xs) - 1)\n" },
    expected: { "stats.py": "def mean(xs):\n    return sum(xs) / len(xs)\n" },
  },
  {
    id: "json-config",
    prompt: "In config.json, set retries to 5 and add \"verbose\": true after timeoutMs.",
    files: { "config.json": config },
    expected: { "config.json": swap(swap(config, '"retries": 3', '"retries": 5'), '"timeoutMs": 1000', '"timeoutMs": 1000,\n  "verbose": true') },
  },
  {
    id: "markdown-table",
    prompt: "In TOOLS.md, edit is now owned by Dee.",
    files: { "TOOLS.md": table },
    expected: { "TOOLS.md": swap(table, "| edit | Bo |", "| edit | Dee |") },
  },
];
