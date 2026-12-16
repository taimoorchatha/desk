// On every page while any guard rail is loosened, so one is never out of
// sight (docs/principles.md 6). It reads again when the page shown changes
// and when the owner comes back to the tab: that is when a switch flipped in
// Settings, or a hand edit of permissions.json, would have changed the count.
import { useEffect } from "react";
import type { StatusItemProps } from "../../slots.tsx";
import { showGuardRailsSection } from "./section.tsx";
import { reloadGuardRails, useGuardRails } from "./state.ts";

export function LoosenedBadge({ page }: StatusItemProps) {
  const { answer } = useGuardRails();
  useEffect(() => {
    void reloadGuardRails();
  }, [page]);
  useEffect(() => {
    const onFocus = () => void reloadGuardRails();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const loosened = (answer?.rails ?? []).filter((rail) => rail.state === "loosened");
  if (loosened.length === 0) return null;
  const titles = loosened.map((rail) => rail.title).join("; ");
  return (
    <div className="banner" title={titles}>
      Guard rails loosened: {loosened.length}. <a href="#settings" onClick={showGuardRailsSection}>See which, and how to change each</a>
    </div>
  );
}
