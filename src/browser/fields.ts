// Decides whether the agent may type into a form field, from what the field says
// about itself. fieldKind stays pure; the readers at the end run in the page.
export interface FieldInfo {
  type?: string;
  autocomplete?: string;
  label?: string;
  name?: string;
  id?: string;
  placeholder?: string;
}

// refused: never typed or read. asked: the owner approves each time. plain: fine.
export type FieldKind = "refused" | "asked" | "plain";

const REFUSED_TOKENS = ["current-password", "new-password", "one-time-code"];

// The long words can't be mistaken for another word, so they match inside one
// ("newpassword", "accesstoken"). The short ones must start a word and may be
// followed by a digit but not a letter, so "cvv2" matches and "spinner" doesn't.
const ASKED_WORDS = new RegExp(
  "(password|passcode|secret|token)|\\b(" +
    ["pin ?code", "otp ?code", "pin", "cvv", "cvc", "security ?code", "card ?number", "iban", "account ?number", "routing ?number", "ssn", "api ?key", "access ?key", "2fa", "otp", "verification ?code"].join("|") +
    ")s?(?![a-z])",
);

// "apiKey", "api_key" and "API-KEY" all become "api key"; "APIToken" becomes
// "api token" and "cvv2" becomes "cvv 2".
function spaced(text: string | undefined): string {
  return (text ?? "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z])(\d)/gi, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .toLowerCase();
}

export function fieldKind(field: FieldInfo): FieldKind {
  const tokens = (field.autocomplete ?? "").toLowerCase().split(/\s+/);
  const isCardToken = tokens.some((t) => t.startsWith("cc-"));
  const isRefusedToken = tokens.some((t) => REFUSED_TOKENS.includes(t));
  if (field.type?.toLowerCase() === "password" || isCardToken || isRefusedToken) return "refused";

  const description = [field.label, field.name, field.id, field.placeholder].map(spaced).join("\n");
  return ASKED_WORDS.test(description) ? "asked" : "plain";
}

// ---------- Read in the page by the host ----------

// The roles a typed value shows under, so a password's value can be hidden.
export const FIELD_ROLES = ["textbox", "searchbox", "combobox", "spinbutton"];
export const fieldAttributes = (el: Element) => ({ type: el.getAttribute("type") ?? undefined, autocomplete: el.getAttribute("autocomplete") ?? undefined });

// What Playwright's fill types into: for an element that isn't a control, the
// control of the label around it, so a label can't stand in for a password
// field. It runs in the page, so it uses nothing from outside itself.
export const typingTarget = (el: Element) => {
  const controls = "a, input, textarea, button, select, option, optgroup, [role=link], [role=button], [role=checkbox], [role=radio]";
  const isControl = el.matches(controls) || (el as HTMLElement).isContentEditable;
  const target = (isControl ? null : el.closest("label")?.control) ?? el;
  const attribute = (name: string) => target.getAttribute(name) ?? undefined;
  const byId = (id: string) => target.ownerDocument.getElementById(id)?.textContent ?? "";
  const labelledBy = (attribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean).map(byId);
  const labels = Array.from((target as HTMLInputElement).labels ?? [], (label) => label.textContent ?? "");
  const label = [attribute("aria-label"), ...labelledBy, ...labels].filter(Boolean).join(" ");
  // The field's own frame, which may be another site's iframe. An about:blank
  // or srcdoc frame takes its parent's origin; a file: page has none, so its URL stands in.
  const doc = target.ownerDocument;
  const origin = doc.defaultView?.origin ?? "null";
  const isFile = doc.location.href.startsWith("file:");
  const site = origin !== "null" ? origin : isFile ? doc.location.href.split(/[?#]/)[0] : "a frame with no site of its own (sandboxed or data:)";
  return { tag: target.tagName.toLowerCase(), type: attribute("type"), autocomplete: attribute("autocomplete"), label, name: attribute("name"), id: attribute("id"), placeholder: attribute("placeholder"), site };
};

// How the owner's card names a field: what its label says, or failing that its name.
export const fieldName = (field: FieldInfo & { tag: string }) => (field.label || field.name || field.id || field.placeholder || field.tag).trim().slice(0, 120);
