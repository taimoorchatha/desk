// A link to a chat (#t-<id>) anywhere on the page, in a chat, a card or a
// notice, opens through the shell as a sidebar row does. Left to the browser,
// a link to the chat the URL already names does nothing (no hashchange), as
// when a terminal has focus, and Mod+click opens a second desk in a browser
// tab. A click its own package handled is left alone, and Shift or Alt keep
// the browser's meaning. Returns the cleanup.
export function followChatLinks(open: (thread: string, beside: boolean) => void): () => void {
  const onClick = (e: MouseEvent) => {
    const link = (e.target as Element | null)?.closest?.('a[href^="#t-"]');
    const isOpenClick = e.button === 0 && !e.shiftKey && !e.altKey;
    if (!link || e.defaultPrevented || !isOpenClick) return;
    e.preventDefault();
    open(link.getAttribute("href")!.slice("#t-".length), e.metaKey || e.ctrlKey);
  };
  document.addEventListener("click", onClick);
  return () => document.removeEventListener("click", onClick);
}
