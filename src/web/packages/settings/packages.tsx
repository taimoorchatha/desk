// "Loaded packages" in Settings: every package desk loaded, and whether it is on.
// A package whose register threw is off, with the error that stopped it, so
// the owner sees what failed without opening the console.
// It reads the registry, never the package list: the list imports this
// package, so importing it back would break loading settings on its own.
import { failedPackages, registeredIds, useRegistry } from "../../slots.tsx";

export function PackagesSection() {
  useRegistry();
  const onIds = registeredIds();
  const failedById = new Map(failedPackages.map((each) => [each.id, each.error]));
  const offIds = [...failedById.keys()].filter((id) => !onIds.includes(id));

  return (
    <section className="settings-section">
      <h2>Loaded packages</h2>
      <p className="notice">What desk loaded. Each one can be left out without breaking the rest.</p>
      <ul>
        {onIds.map((id) => (
          <li key={id}>
            <code>{id}</code> on
          </li>
        ))}
        {offIds.map((id) => (
          <li key={id}>
            <code>{id}</code> <span className="error">off, failed: {failedById.get(id)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
