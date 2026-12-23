// "Guard rails" in Settings: every guard rail desk has, whether it stands as
// shipped, where its setting comes from and how the owner changes it
// (docs/principles.md 6). The switches are the owner's shell and files; this
// section brings back an earlier permissions.json and edits the sandbox's,
// skills' and YOLO's switches in it.
// Every string is shown as text: a rule's own words can hold anything.
import { useEffect, useState } from "react";
import type { GuardRail, GuardRailState } from "../../../permissions/guard-rails.ts";
import { registeredIds } from "../../slots.tsx";
import { SandboxSwitch } from "./sandbox-switch.tsx";
import { SkillsSwitch } from "./skills-switch.tsx";
import { YoloForm } from "./yolo-form.tsx";
import { forgetRestoredStamp, reloadGuardRails, restoredStamp, restoreVersion, useGuardRails } from "./state.ts";
import "./guard-rails.css";

const STATE_LABELS: Record<GuardRailState, string> = { default: "as shipped", loosened: "loosened", tightened: "tightened", fixed: "fixed" };

// Rows whose switch is another section of this page: the package that draws
// it, the section's id in #settings/<id>, and its heading.
const OTHER_SECTIONS: Record<string, { packageId: string; section: string; heading: string }> = {
  "env-files": { packageId: "env-files", section: "env-files", heading: ".env files" },
  "peer-work": { packageId: "peers", section: "peers", heading: "Work requested by another chat" },
};

function Rail({ rail }: { rail: GuardRail }) {
  const other = OTHER_SECTIONS[rail.id];
  // A package that is off draws no section to go to.
  const isOtherShown = other !== undefined && registeredIds().includes(other.packageId);
  return (
    <li className="guard-rail">
      <strong>{rail.title}</strong> <span className={`badge ${rail.state}`}>{STATE_LABELS[rail.state]}</span>
      <p>{rail.detail}</p>
      {rail.state === "fixed" && <p className="notice">{rail.howToChange}</p>}
      {rail.state !== "fixed" && (
        <p className="notice">
          Set by {rail.source}. To change it: {rail.howToChange}{" "}
          {isOtherShown && <a href={`#settings/${other.section}`}>Go to {other.heading}</a>}
        </p>
      )}
    </li>
  );
}

// The badge's link lands on this section: at once when Settings is the page
// shown, else as the section mounts.
let mountedSection: HTMLElement | null = null;
let showWhenMounted = false;

export function showGuardRailsSection(): void {
  if (mountedSection) return mountedSection.scrollIntoView();
  showWhenMounted = true;
}

function sectionMounted(section: HTMLElement | null): void {
  mountedSection = section;
  if (!section || !showWhenMounted) return;
  showWhenMounted = false;
  section.scrollIntoView();
}

function showNotice(notice: HTMLElement | null): void {
  notice?.scrollIntoView();
}

// The saved versions and the way back to one. Restore takes two clicks in two
// places: the first only asks, and the yes is drawn beside it. So a
// double-click, or a list that moved under the pointer, restores nothing.
function Versions({ versions }: { versions: string[] }) {
  // The version whose Restore was clicked, waiting for a yes or a cancel.
  const [chosen, setChosen] = useState<string | null>(null);
  const [isRestoring, setIsRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  // The version the page was loaded again for. Said once: the next load forgets it.
  const [restored] = useState(restoredStamp);
  useEffect(() => {
    if (restored) forgetRestoredStamp();
  }, []);

  function choose(stamp: string | null) {
    setChosen(stamp);
    setRestoreError(null);
  }

  async function restore(stamp: string) {
    // One at a time: a second click while desk answers would restore again.
    if (isRestoring) return;
    setIsRestoring(true);
    try {
      // On success the page loads again, and the list stays off until it does.
      await restoreVersion(stamp);
    } catch (err) {
      setRestoreError(String(err));
      setIsRestoring(false);
    }
  }

  if (versions.length === 0) return null;
  return (
    <>
      <h3>Earlier versions of permissions.json</h3>
      <p className="notice">The file as it was before each change desk made to it. Restoring one keeps the current file as a version too.</p>
      <ul>
        {versions.map((stamp) => (
          <li key={stamp}>
            {/* Restore stays where it was, switched off, so a second click on the same spot lands on nothing. */}
            {stamp} <button disabled={stamp === chosen || isRestoring} onClick={() => choose(stamp)}>Restore</button>
            {stamp === chosen && (
              <>
                {" "}Replace permissions.json with this version?{" "}
                <button disabled={isRestoring} onClick={() => void restore(stamp)}>Yes, restore it</button>{" "}
                <button disabled={isRestoring} onClick={() => choose(null)}>Cancel</button>
                {restoreError && <span className="error"> {restoreError}</span>}
              </>
            )}
          </li>
        ))}
      </ul>
      {/* Under the list, so it moves no row. The loaded page opens at its top, so the notice brings itself into view. */}
      {restored && <p className="notice" role="status" ref={showNotice}>Restored the version from {restored}.</p>}
    </>
  );
}

export function GuardRailsSection() {
  const { answer, error } = useGuardRails();
  useEffect(() => {
    void reloadGuardRails();
  }, []);

  const rails = answer?.rails ?? [];
  const switched = rails.filter((rail) => rail.state !== "fixed");
  const fixed = rails.filter((rail) => rail.state === "fixed");
  return (
    <section className="settings-section guard-rails" ref={sectionMounted}>
      <h2>Guard rails</h2>
      <p className="notice">
        Everything desk ships safe, and what you have changed. Only you can loosen a guard rail: in the shell that starts desk, in
        a file in desk's folder, or in Settings. A chat, a tool or a command can't.
      </p>
      {/* A switch flipped in another section of this page shows here once that section announces it, or after this, a change of page, or a return to the tab. */}
      <button className="link" onClick={() => void reloadGuardRails()}>Check again</button>
      {error && <p className="error">{error}</p>}
      {answer?.sandbox && <SandboxSwitch sandbox={answer.sandbox} />}
      {answer?.skills && <SkillsSwitch skills={answer.skills} />}
      <ul>{switched.map((rail) => <Rail key={rail.id} rail={rail} />)}</ul>
      {/* Keyed by the values, so a read of a changed file starts the form again from them. */}
      {answer?.yolo && <YoloForm key={JSON.stringify(answer.yolo)} yolo={answer.yolo} />}
      {fixed.length > 0 && <h3>Fixed in this version</h3>}
      {fixed.length > 0 && <p className="notice">These have no switch, and each says why.</p>}
      <ul>{fixed.map((rail) => <Rail key={rail.id} rail={rail} />)}</ul>
      <Versions versions={answer?.versions ?? []} />
    </section>
  );
}
