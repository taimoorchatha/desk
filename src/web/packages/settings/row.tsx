// One row of a Settings section: the label (and help under it) on the left,
// the control on the right. Every package's section uses it, so the page
// reads the same everywhere and the filter can find a row by its label.
import { createContext, type ReactNode, useContext, useEffect } from "react";

// The page gives each section one of these, so a row's label is known to the
// section list's filter. Outside the page, such as in a test, it is null.
export const RowLabels = createContext<((label: string) => () => void) | null>(null);

type Props = {
  label: string;
  help?: ReactNode; // muted, under the label
  warning?: ReactNode; // what a guard-rail switch lets through: always shown, never on hover
  wide?: boolean; // a text box or a picker that takes the row's full width under the label
  // false for a control that isn't one field, such as a picker with its own
  // popup: a click on a label's text would reach the control's first button.
  asLabel?: boolean;
  children: ReactNode; // the control: a checkbox, a select, an input
};

export function SettingRow({ label, help, warning, wide = false, asLabel = true, children }: Props) {
  const report = useContext(RowLabels);
  // The label counts while the row is drawn; the returned function takes it back.
  useEffect(() => {
    if (report) return report(label);
  }, [report, label]);
  return (
    <div className={wide ? "setting-row wide" : "setting-row"}>
      {asLabel ? (
        <label className="setting-main">
          <span className="setting-label">{label}</span>
          {children}
        </label>
      ) : (
        <div className="setting-main">
          <span className="setting-label">{label}</span>
          {children}
        </div>
      )}
      {help && <p className="setting-help">{help}</p>}
      {warning && <p className="setting-warning">{warning}</p>}
    </div>
  );
}
