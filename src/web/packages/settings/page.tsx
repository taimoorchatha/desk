// The Settings page at #settings: a list of sections on the left, grouped and
// filterable, and the chosen one on the right. #settings/<id> opens a section.
// Every section stays mounted, hidden when not chosen, so each loads once as
// before and the filter knows every row's label.
import { type ComponentType, type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Contained, contributorsOf, useRegistry } from "../../slots.tsx";
import { RowLabels } from "./row.tsx";
import "./settings.css";

// The order of the groups in the list. A section naming none of these, or no
// group at all, goes under Other, at the end.
export const GROUPS = ["General", "Models", "Chats", "Tools and safety", "Data", "Packages"];
const OTHER = "Other";

export type Section = { id: string; title: string; group: string; guardRail: boolean; packageId: string; render: ComponentType };

// A settings.section contribution names its id, title and group; one from a
// package that names none still shows, under its package's id.
export function sectionsOf(list: ReturnType<typeof contributorsOf>): Section[] {
  const sections: Section[] = [];
  const taken = new Set<string>();
  for (const { packageId, contribution } of list) {
    if (!contribution.render) continue;
    const named = typeof contribution.id === "string" ? contribution.id : packageId;
    let id = named;
    for (let n = 2; taken.has(id); n++) id = `${named}-${n}`;
    taken.add(id);
    const title = typeof contribution.title === "string" ? contribution.title : packageId;
    const group = typeof contribution.group === "string" && GROUPS.includes(contribution.group) ? contribution.group : OTHER;
    sections.push({ id, title, group, guardRail: contribution.guardRail === true, packageId, render: contribution.render });
  }
  const rankOf = (section: Section) => (section.group === OTHER ? GROUPS.length : GROUPS.indexOf(section.group));
  return sections.sort((a, b) => rankOf(a) - rankOf(b));
}

function sectionFromHash(): string {
  const match = location.hash.match(/^#settings\/(.+)$/);
  return match ? match[1]! : "";
}

function useChosenSection(): string {
  const [chosen, setChosen] = useState(sectionFromHash);
  useEffect(() => {
    const onChange = () => setChosen(sectionFromHash());
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return chosen;
}

// Row labels by section id, each counted, since two rows may share a label.
type Labels = Map<string, Map<string, number>>;

function useRowLabels(): { labels: Labels; reporterFor: (id: string) => (label: string) => () => void } {
  const labels = useRef<Labels>(new Map()).current;
  const reporters = useRef(new Map<string, (label: string) => () => void>()).current;
  // Bumped when a row comes or goes, so the filtered list follows a section that loads late.
  const [, setVersion] = useState(0);
  function reporterFor(id: string) {
    const known = reporters.get(id);
    if (known) return known;
    const report = (label: string) => {
      const counts = labels.get(id) ?? new Map<string, number>();
      labels.set(id, counts);
      counts.set(label, (counts.get(label) ?? 0) + 1);
      setVersion((version) => version + 1);
      return () => {
        counts.set(label, counts.get(label)! - 1);
        if (counts.get(label) === 0) counts.delete(label);
        setVersion((version) => version + 1);
      };
    };
    reporters.set(id, report);
    return report;
  }
  return { labels, reporterFor };
}

// The list scrolls on its own. A deep link to a late section centres its link
// there, moving only the list: scrollIntoView would scroll the section too.
export function showLink(link: HTMLAnchorElement | null): void {
  const list = link?.closest(".settings-nav");
  if (!link || !list) return;
  const isAbove = link.offsetTop < list.scrollTop;
  const isBelow = link.offsetTop + link.offsetHeight > list.scrollTop + list.clientHeight;
  if (isAbove || isBelow) list.scrollTop = link.offsetTop - list.clientHeight / 2;
}

// The list and the sections share one scroller, so a newly chosen section
// would open as far down as the last one was read. The first section shown
// keeps its place: a link that brought it into view has already scrolled.
function useTopOnChange(current: string) {
  const scroller = useRef<HTMLDivElement>(null);
  const shownBefore = useRef(current);
  useLayoutEffect(() => {
    if (shownBefore.current === current) return;
    shownBefore.current = current;
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [current]);
  return scroller;
}

function grouped(sections: Section[]): { group: string; items: Section[] }[] {
  return [...GROUPS, OTHER].map((group) => ({ group, items: sections.filter((section) => section.group === group) })).filter((each) => each.items.length > 0);
}

function matches(section: Section, labels: Labels, query: string): boolean {
  if (query === "") return true;
  if (section.title.toLowerCase().includes(query)) return true;
  const rowLabels = [...(labels.get(section.id)?.keys() ?? [])];
  return rowLabels.some((label) => label.toLowerCase().includes(query));
}

export function SettingsPage() {
  const registryVersion = useRegistry();
  const sections = useMemo(() => sectionsOf(contributorsOf("settings.section")), [registryVersion]);
  const chosen = useChosenSection();
  const [filter, setFilter] = useState("");
  const { labels, reporterFor } = useRowLabels();

  const current = sections.some((section) => section.id === chosen) ? chosen : (sections[0]?.id ?? "");
  const scroller = useTopOnChange(current);
  const query = filter.trim().toLowerCase();
  const shown = sections.filter((section) => matches(section, labels, query));
  const groups = grouped(shown);

  // Enter opens the first section the filter leaves.
  function onFilterKey(event: KeyboardEvent) {
    if (event.key !== "Enter" || shown.length === 0) return;
    location.hash = `#settings/${shown[0]!.id}`;
  }

  // Built only when the sections or the choice change, so a row reporting its
  // label re-renders the list, not every section.
  const panes = useMemo(
    () =>
      sections.map(({ id, packageId, render: Render }) => (
        <div key={id} className="settings-pane" hidden={id !== current}>
          <RowLabels.Provider value={reporterFor(id)}>
            <Contained packageId={packageId}>
              <Render />
            </Contained>
          </RowLabels.Provider>
        </div>
      )),
    [sections, current],
  );

  return (
    <div className="settings" ref={scroller}>
      <nav className="settings-nav" aria-label="Settings sections">
        <h1>Settings</h1>
        <input type="search" className="settings-filter" aria-label="Filter settings" placeholder="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={onFilterKey} />
        {/* On a narrow screen this select stands in for the filter and the list (settings.css). It lists every section, so the chosen one is always an option. */}
        <select className="settings-picker" aria-label="Settings section" value={current} onChange={(e) => (location.hash = `#settings/${e.target.value}`)}>
          {grouped(sections).map(({ group, items }) => (
            <optgroup key={group} label={group}>
              {items.map((section) => (
                <option key={section.id} value={section.id}>
                  {section.guardRail ? `${section.title} (guard rail)` : section.title}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <div className="settings-groups">
          {groups.map(({ group, items }) => (
            <div key={group} className="settings-group">
              <p className="settings-group-title">{group}</p>
              <ul>
                {items.map((section) => (
                  <li key={section.id}>
                    <a href={`#settings/${section.id}`} aria-current={section.id === current ? "page" : undefined} ref={section.id === current ? showLink : undefined}>
                      {section.title}
                      {section.guardRail && <span className="settings-rail-mark" title="Changes what a guard rail allows">guard rail</span>}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        {shown.length === 0 && <p className="notice">No section matches.</p>}
      </nav>
      <div className="settings-content">{panes}</div>
    </div>
  );
}
