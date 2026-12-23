// On every page while any guard rail is loosened, so one is never out of
// sight (docs/principles.md 6). It reads again when the page shown changes,
// when the owner comes back to the tab (a hand edit of permissions.json), and
// when a Settings section announces that its switch changed.
import { useEffect } from "react";
import { GUARD_RAILS_CHANGED } from "../../api.ts";
import type { StatusItemProps } from "../../slots.tsx";
import { HideableBanner } from "../../warnings.tsx";
import { showGuardRailsSection } from "./section.tsx";
import { reloadGuardRails, useGuardRails } from "./state.ts";

export function LoosenedBadge({ page }: StatusItemProps) {
  const { answer } = useGuardRails();
  useEffect(() => {
    void reloadGuardRails();
  }, [page]);
  useEffect(() => {
    const reread = () => void reloadGuardRails();
    window.addEventListener("focus", reread);
    window.addEventListener(GUARD_RAILS_CHANGED, reread);
    return () => {
      window.removeEventListener("focus", reread);
      window.removeEventListener(GUARD_RAILS_CHANGED, reread);
    };
  }, []);

  const loosened = (answer?.rails ?? []).filter((rail) => rail.state === "loosened");
  if (loosened.length === 0) return null;
  const titles = loosened.map((rail) => rail.title).join("; ");
  // Which rails are loosened, not how many: loosening one and tightening another still shows the banner.
  const which = loosened.map((rail) => rail.id).sort().join(",");
  return (
    <HideableBanner warning="guard-rails" state={which} mark={`Guard rails loosened: ${loosened.length}`} title={titles}>
      Guard rails loosened: {loosened.length}. <a href="#settings/guard-rails" onClick={showGuardRailsSection}>See which, and how to change each</a>
    </HideableBanner>
  );
}
