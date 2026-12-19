// Decides whether the agent may type into a form field, from what the field says
// about itself. The host reads these properties from the page; this stays pure.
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
