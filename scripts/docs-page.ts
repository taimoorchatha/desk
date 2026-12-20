// Builds one browsable HTML page from desk's docs and its GitHub issues, so the
// owner can read the specs visually. Run: bun scripts/docs-page.ts <out.html>
// Markdown is rendered here, at build time, from our own trusted files.
import { marked } from "marked";

type Issue = { number: number; title: string; state: string; labels: { name: string }[]; milestone: { title: string } | null };

const docs = [
  { id: "principles", title: "Principles", file: "docs/principles.md" },
  { id: "overview", title: "Overview", file: "docs/README.md" },
  { id: "rules", title: "Rules", file: "CLAUDE.md" },
  { id: "m1", title: "M1 spec: chat", file: "docs/spec/m1.md" },
  { id: "m2", title: "M2 spec: harness", file: "docs/spec/m2.md" },
  { id: "m3", title: "M3 spec: safety", file: "docs/spec/m3.md" },
  { id: "release", title: "Release v0.1", file: "docs/spec/release-v0.1.md" },
  { id: "chats", title: "Chats talking to chats (P0)", file: "docs/spec/chats.md" },
  { id: "m5a", title: "M5a spec: skills and agents", file: "docs/spec/m5a.md" },
  { id: "m7", title: "M7 spec: self-editing (v0.2)", file: "docs/spec/m7.md" },
  { id: "editing", title: "Editing and LSP (P1)", file: "docs/spec/editing.md" },
  { id: "quality", title: "Code quality (P1)", file: "docs/spec/quality.md" },
  { id: "cloud", title: "Cloud: your own servers, in sync", file: "docs/spec/cloud.md" },
  { id: "v01-plan", title: "v0.1 plan: waves and decisions", file: "docs/spec/v0.1-plan.md" },
  { id: "security-audit", title: "Security audit log", file: "docs/security/audit.md" },
  { id: "review-followups", title: "Review follow-ups", file: "docs/review/followups.md" },
  { id: "signin", title: "Sign-in", file: "docs/spec/signin.md" },
  { id: "yolo", title: "YOLO", file: "docs/spec/yolo.md" },
  { id: "workspace-change", title: "Workspace change", file: "docs/spec/workspace-change.md" },
  { id: "branches", title: "Fork, tree and /btw", file: "docs/spec/branches.md" },
  { id: "placement", title: "Chat placement", file: "docs/spec/placement.md" },
  { id: "pool", title: "Pool: many agents, one machine, and servers", file: "docs/spec/pool.md" },
  { id: "hosted", title: "desk from a URL", file: "docs/spec/hosted.md" },
  { id: "new-thread", title: "New thread: one click, a dropdown, defaults", file: "docs/spec/new-thread.md" },
  { id: "tonight", title: "Tonight's build plan (2026-12-16)", file: "docs/spec/tonight.md" },
  { id: "providers", title: "Providers: OpenAI and open models next", file: "docs/spec/providers.md" },
  { id: "browser", title: "Browser for agents (P1)", file: "docs/spec/browser.md" },
  { id: "ui", title: "UI packages", file: "docs/spec/ui-packages.md" },
  { id: "chatgpt", title: "ChatGPT plan sign-in", file: "docs/spec/chatgpt.md" },
  { id: "acp", title: "Agents over ACP: Kiro, Codex, Claude Agent", file: "docs/spec/acp.md" },
  { id: "ultracode", title: "Ultracode: workflows the model writes", file: "docs/spec/ultracode.md" },
  { id: "import", title: "Import chats from other tools", file: "docs/spec/import.md" },
  { id: "child-chats", title: "Child chats", file: "docs/spec/child-chats.md" },
  { id: "terminal", title: "Terminal pane", file: "docs/spec/terminal.md" },
  { id: "connectors", title: "Connectors: Notion and other MCP servers", file: "docs/spec/connectors.md" },
  { id: "awareness", title: "Awareness: a chat knows its harness", file: "docs/spec/awareness.md" },
  { id: "memory", title: "Memory: instructions, saved notes, long chats", file: "docs/spec/memory.md" },
  { id: "modes", title: "Modes and forbidden commands", file: "docs/spec/modes.md" },
  { id: "compaction", title: "Long chats: context meter and compaction", file: "docs/spec/compaction.md" },
  { id: "observational-memory", title: "Observational memory: opt-in compaction and memory", file: "docs/spec/observational-memory.md" },
  { id: "context-menu", title: "Context menu: desk's own right-click menu", file: "docs/spec/context-menu.md" },
  { id: "mobile", title: "Mobile: open panes as one scrolling list of rows", file: "docs/spec/mobile.md" },
  { id: "output-styles", title: "Output styles: how a chat writes", file: "docs/spec/output-styles.md" },
  { id: "uat", title: "Golden paths", file: "docs/uat/golden-path.md" },
  { id: "runs", title: "UAT runs", file: "docs/uat/runs.md" },
];

// undefined when gh can't list them, such as when it is signed out: the rest
// of the page is still worth publishing.
async function issues(): Promise<Issue[] | undefined> {
  const proc = Bun.spawn(["gh", "issue", "list", "-R", "taimoorchatha/desk", "--state", "all", "--limit", "200",
    "--json", "number,title,state,labels,milestone"], { stderr: "pipe" });
  const text = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) return undefined;
  return JSON.parse(text);
}

function escape(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function issuesSection(list: Issue[]): string {
  const byMilestone = new Map<string, Issue[]>();
  for (const issue of list.sort((a, b) => a.number - b.number)) {
    const key = issue.milestone?.title ?? "No milestone";
    byMilestone.set(key, [...(byMilestone.get(key) ?? []), issue]);
  }
  const groups = [...byMilestone].map(([milestone, items]) => {
    const rows = items.map((i) => `<tr class="${i.state.toLowerCase()}"><td>#${i.number}</td><td>${escape(i.title)}</td>` +
      `<td>${i.labels.map((l) => `<span class="tag">${escape(l.name)}</span>`).join(" ")}</td><td>${i.state === "OPEN" ? "open" : "closed"}</td></tr>`);
    return `<h2>${escape(milestone)}</h2><div class="scroll"><table><thead><tr><th>#</th><th>Issue</th><th>Labels</th><th>State</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
  });
  const open = list.filter((i) => i.state === "OPEN").length;
  return `<h1>Issues</h1><p class="lede">${open} open, ${list.length - open} closed. Source: GitHub issues on taimoorchatha/desk.</p>${groups.join("")}`;
}

const out = process.argv[2];
if (!out) throw new Error("usage: bun scripts/docs-page.ts <out.html>");

const sections: { id: string; title: string; html: string }[] = [];
for (const doc of docs) sections.push({ id: doc.id, title: doc.title, html: await marked.parse(await Bun.file(doc.file).text()) });
const list = await issues();
const unavailable = "<h1>Issues</h1><p class=\"lede\">Not shown: gh couldn't list the issues (signed out?). Until it is signed in, docs/review/followups.md tracks the open work.</p>";
sections.push({ id: "issues", title: "Issues", html: list ? issuesSection(list) : unavailable });

const template = (await Bun.file("scripts/docs-page.html").text()).replace("<!--LOGO-->", await Bun.file("assets/logo.svg").text());
const nav = sections.map((s) => `<a href="#${s.id}">${escape(s.title)}</a>`).join("");
const body = sections.map((s) => `<section id="${s.id}" class="doc">${s.html}</section>`).join("");
await Bun.write(out, template.replace("<!--NAV-->", nav).replace("<!--BODY-->", body).replace("<!--DATE-->", new Date().toLocaleString()));
console.log(`wrote ${out}`);
