// What the browser's host keeps of one chat's browser between calls: its tabs,
// each tab's console and network entries, and the browser's downloads, with the
// caps in docs/spec/browser.md ("What comes back, and how big").
import { statSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { Browser, BrowserContext, Download, Page, Request } from "playwright-core";
import { isRefused, type UrlRules } from "./urls.ts";

export const MAX_TABS = 10;
const CONSOLE_KEPT = 200;
const CONSOLE_SHOWN = 50;
const NETWORK_KEPT = 300;
const NETWORK_SHOWN = 100;
const ENTRY_CHARS = 500;
const MAX_DOWNLOADS = 20;
const DOWNLOAD_CAP = 100 * 1024 * 1024;
// Long enough for a click's popup or download to show up, short enough that a
// click stays well inside the session's 10 s limit for a call.
const SETTLE_MS = 300;
const DOWNLOAD_WAIT_MS = 3_000;
const OWNER_TURN_HIDDEN = "(desk hid what the page logged while the owner had the browser)";

export interface ConsoleEntry {
  n: number;
  type: string;
  text: string;
}
export interface NetworkEntry {
  n: number;
  method: string;
  url: string;
  type: string;
  status: number | null;
  size: number | null;
  failed?: string;
}
export interface Tab {
  id: string;
  page: Page;
  console: ConsoleEntry[];
  network: NetworkEntry[];
  seq: number; // numbers both lists, so `after` picks up where a call left off
  title: string; // the last title the page gave
  titleRead?: Promise<void>;
}
export interface DownloadEntry {
  id: string;
  name: string;
  state: "downloading" | "finished" | "failed";
  size?: number;
  error?: string;
  download: Download;
  done: Promise<void>;
}
export interface Session {
  browser: Browser;
  context: BrowserContext;
  rules: UrlRules;
  saveRefusal: (path: string) => string | undefined;
  tabs: Tab[];
  current: string;
  downloads: DownloadEntry[];
  owner: boolean; // the owner has taken the browser over (#109)
  ownerUrls: Set<string>; // the addresses the owner's pages reached in their turns
}

// A page the owner reached in their turn can carry what they typed or what a
// sign-in sent back in its address (a GET form's values, an OAuth code, a token
// in the fragment), so the agent gets that address without its query and
// fragment, as noteRequest does for every request.
export function agentUrl(session: Session, url: string): string {
  return session.ownerUrls.has(url) ? url.split(/[?#]/, 1)[0]! : url;
}

// framenavigated notes each page as the owner reaches it; this catches any
// page whose event comes late, after each input and as the turn ends.
export function noteOwnerPages(session: Session): void {
  for (const tab of session.tabs) session.ownerUrls.add(tab.page.url());
}

export function currentTab(session: Session): Tab {
  const tab = session.tabs.find((t) => t.id === session.current);
  if (!tab) throw new Error("No tab is open. Open one with browser_tabs (new).");
  return tab;
}

export const currentPage = (session: Session): Page => currentTab(session).page;

function keep<T extends { n: number }>(tab: Tab, list: T[], cap: number, entry: Omit<T, "n">): void {
  tab.seq += 1;
  list.push({ ...entry, n: tab.seq } as T);
  if (list.length > cap) list.shift();
}

// Never headers, cookies, bodies or the query string: signed URLs and tokens live there.
async function noteRequest(session: Session, tab: Tab, request: Request, failure?: string): Promise<void> {
  // A refused frame's requests are its server's choices, paths included. Read
  // now: desk blanks the frame later, when it next looks.
  if (isRefused(request.frame().url(), session.rules)) return;
  // A refused URL the route didn't abort was a redirect hop it never saw, so
  // its status and size came from the refused server.
  const hidden = failure !== undefined || isRefused(request.url(), session.rules);
  const response = hidden ? null : await request.response().catch(() => null);
  const sizes = hidden ? null : await request.sizes().catch(() => null);
  const url = request.url().split(/[?#]/, 1)[0]!.slice(0, ENTRY_CHARS);
  const entry = { method: request.method().slice(0, ENTRY_CHARS), url, type: request.resourceType(), status: response?.status() ?? null, size: sizes?.responseBodySize ?? null };
  keep<NetworkEntry>(tab, tab.network, NETWORK_KEPT, failure ? { ...entry, failed: failure.slice(0, ENTRY_CHARS) } : entry);
}

function addDownload(session: Session, download: Download): void {
  // download.url() is the last URL of a redirect chain, whose hops the route
  // never saw. A refused server chose the file's name, so it isn't shown.
  const fromRefused = isRefused(download.url(), session.rules);
  const name = fromRefused ? "" : download.suggestedFilename().slice(0, ENTRY_CHARS);
  const entry: DownloadEntry = { id: `d${session.downloads.length + 1}`, name, state: "downloading", download, done: Promise.resolve() };
  session.downloads.push(entry);
  const fail = (error: string) => Object.assign(entry, { state: "failed", error });
  if (fromRefused) {
    fail("it came from a local or private address, closed to the browser, so desk deleted it");
    entry.done = download.cancel().then(() => download.delete()).catch(() => undefined);
    return;
  }
  if (session.downloads.length > MAX_DOWNLOADS) {
    fail(`this browser has had ${MAX_DOWNLOADS} downloads, desk's limit`);
    entry.done = download.cancel().catch(() => undefined);
    return;
  }
  // Playwright keeps it in the chat's temp folder; desk's own process never opens it.
  entry.done = download
    .path()
    .then(async (path) => {
      const size = statSync(path).size;
      if (size <= DOWNLOAD_CAP) return void Object.assign(entry, { state: "finished", size });
      fail("it is over 100 MB, desk's limit, so desk deleted it");
      await download.delete();
    })
    .catch((err: Error) => void fail(err.message.split("\n")[0]!));
}

// A page stuck in a script loop never answers page.title(), which would hang
// the owner's live view and the agent's tab list. So a read waits a little,
// then the tab keeps the last title it gave; one read per tab at a time, so a
// stuck page doesn't pile them up.
const TITLE_WAIT_MS = 500;

export async function tabTitle(tab: Tab): Promise<string> {
  tab.titleRead ??= tab.page
    .title()
    .then((title) => void (tab.title = title))
    .catch(() => undefined)
    .finally(() => (tab.titleRead = undefined));
  await Promise.race([tab.titleRead, sleep(TITLE_WAIT_MS)]);
  return tab.title;
}

export function closeTab(session: Session, tab: Tab): void {
  session.tabs = session.tabs.filter((t) => t !== tab);
  if (session.current === tab.id) session.current = session.tabs.at(-1)?.id ?? "";
}

// Every page the context opens comes here: the first tab, a new tab, a popup.
// Ids are the lowest free t1 to t10, so they stay inside what the tools accept.
export function addTab(session: Session, page: Page): Tab | undefined {
  const known = session.tabs.find((t) => t.page === page);
  if (known) return known;
  if (session.tabs.length >= MAX_TABS) {
    void page.close().catch(() => undefined);
    return undefined;
  }
  const used = new Set(session.tabs.map((t) => t.id));
  let number = 1;
  while (used.has(`t${number}`)) number += 1;
  const tab: Tab = { id: `t${number}`, page, console: [], network: [], seq: 0, title: "" };
  session.tabs.push(tab);
  // A refused frame's scripts wrote these, or a script it loaded from an allowed
  // site, so while any frame is refused nothing is kept.
  const fromRefused = (urls: string[]) => urls.some((url) => isRefused(url, session.rules)) || page.frames().some((frame) => isRefused(frame.url(), session.rules));
  // A page can log what the owner types (its oninput, an analytics script), so
  // nothing it logs in the owner's turn is kept: one line says so instead.
  const keepConsole = (entry: Omit<ConsoleEntry, "n">) => {
    if (!session.owner) return keep<ConsoleEntry>(tab, tab.console, CONSOLE_KEPT, entry);
    if (tab.console.at(-1)?.text === OWNER_TURN_HIDDEN) return;
    keep<ConsoleEntry>(tab, tab.console, CONSOLE_KEPT, { type: "info", text: OWNER_TURN_HIDDEN });
  };
  page.on("console", (message) => {
    if (fromRefused([message.location().url])) return;
    keepConsole({ type: message.type(), text: message.text().slice(0, ENTRY_CHARS) });
  });
  page.on("pageerror", (error) => {
    // A stack names each script as its URL with :line:column after it.
    const scripts = (error.stack ?? "").match(/\b(https?|file|blob):[^\s)]+/gi) ?? [];
    if (fromRefused(scripts.map((url) => url.replace(/(:\d+){1,2}$/, "")))) return;
    keepConsole({ type: "error", text: error.message.slice(0, ENTRY_CHARS) });
  });
  page.on("requestfinished", (request) => void noteRequest(session, tab, request));
  page.on("requestfailed", (request) => void noteRequest(session, tab, request, request.failure()?.errorText ?? "failed"));
  page.on("download", (download) => addDownload(session, download));
  page.on("framenavigated", (frame) => {
    if (session.owner && frame === page.mainFrame()) session.ownerUrls.add(frame.url());
  });
  page.on("close", () => closeTab(session, tab));
  return tab;
}

export function consoleEntries(tab: Tab, after = 0, errorsOnly = false): ConsoleEntry[] {
  return tab.console.filter((e) => e.n > after && (!errorsOnly || e.type === "error")).slice(-CONSOLE_SHOWN);
}

export function networkEntries(tab: Tab, after = 0, failedOnly = false): NetworkEntry[] {
  const isFailed = (e: NetworkEntry) => e.failed !== undefined || (e.status ?? 0) >= 400;
  return tab.network.filter((e) => e.n > after && (!failedOnly || isFailed(e))).slice(-NETWORK_SHOWN);
}

export function describeDownload(entry: DownloadEntry) {
  const { download: _download, done: _done, ...shown } = entry;
  return shown;
}

// What an action caused besides itself: whether the tab moved, the tabs it
// opened and the downloads it started, each waited for a little.
export async function observed<T extends object>(session: Session, action: () => Promise<T>) {
  const page = currentPage(session);
  const urlBefore = page.url();
  const pagesBefore = new Set(session.tabs.map((t) => t.page));
  const downloadsBefore = session.downloads.length;
  let result: T | undefined;
  let downloadFailure: unknown;
  try {
    result = await action();
  } catch (err) {
    // Playwright fails a navigation to a file as its download starts. That
    // failure alone is the download's; any other error is the call's.
    if (!/Download is starting/.test((err as Error).message)) throw err;
    downloadFailure = err;
  }
  await sleep(SETTLE_MS);
  const started = session.downloads.slice(downloadsBefore);
  if (downloadFailure && started.length === 0) throw downloadFailure;
  await Promise.race([Promise.all(started.map((d) => d.done)), sleep(DOWNLOAD_WAIT_MS)]);
  const opened = session.tabs.filter((t) => !pagesBefore.has(t.page)).map((t) => t.id);
  return { ...result, navigated: page.url() !== urlBefore, opened, downloads: started.map(describeDownload) };
}
