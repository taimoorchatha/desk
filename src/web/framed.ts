// A page on another local port counts as the same site, so it could frame desk
// and trick a click on Allow. A meta CSP ignores frame-ancestors, and the static
// page is served without desk's guard and its X-Frame-Options, so it checks itself.
export function isFramed(win: Pick<Window, "top" | "self">): boolean {
  return win.top !== win.self;
}
