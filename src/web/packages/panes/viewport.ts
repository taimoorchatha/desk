// The part of the page the owner can see, for the maximized row
// (docs/spec/mobile.md, decision 10). iOS Safari doesn't resize the page when
// the keyboard opens: only the visual viewport shrinks, and it may scroll the
// page under it. So the row is placed by --vv-top and --vv-height, and its
// composer sits just above the keyboard. Chrome on Android resizes the page
// itself (the viewport meta's interactive-widget), where these match it.
export function trackViewport(): () => void {
  const view = window.visualViewport;
  if (!view) return () => {};
  const root = document.documentElement.style;
  const update = () => {
    root.setProperty("--vv-top", `${view.offsetTop}px`);
    root.setProperty("--vv-height", `${view.height}px`);
  };
  update();
  view.addEventListener("resize", update);
  view.addEventListener("scroll", update);
  return () => {
    view.removeEventListener("resize", update);
    view.removeEventListener("scroll", update);
    root.removeProperty("--vv-top");
    root.removeProperty("--vv-height");
  };
}
