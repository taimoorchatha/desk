import { expect, test } from "bun:test";
import { fieldKind, type FieldInfo } from "../../src/browser/fields.ts";

const kinds = (cases: FieldInfo[]) => cases.map(fieldKind);

test("password type, and these autocomplete tokens, are refused", () => {
  const refused: FieldInfo[] = [
    { type: "password" }, { type: "PASSWORD" }, { autocomplete: "current-password" }, { autocomplete: "new-password" }, { autocomplete: "one-time-code" },
    { type: "text", autocomplete: "billing cc-number" },
  ];
  expect(kinds(refused)).toEqual(refused.map(() => "refused"));
});

test("every cc- token is refused", () => {
  const tokens = ["cc-name", "cc-given-name", "cc-additional-name", "cc-family-name", "cc-number", "cc-exp", "cc-exp-month", "cc-exp-year", "cc-csc", "cc-type"];
  for (const autocomplete of tokens) expect([autocomplete, fieldKind({ type: "text", autocomplete })]).toEqual([autocomplete, "refused"]);
  expect(fieldKind({ autocomplete: "  CC-Number " })).toBe("refused");
});

test("a text field that says it holds a secret asks the owner", () => {
  const words = ["Password", "Passcode", "PIN", "CVV", "CVC", "Security code", "Card number", "IBAN", "Account number", "Routing number", "SSN", "API key", "Access key", "Secret", "Token", "2FA code", "OTP", "Verification code"];
  for (const label of words) expect([label, fieldKind({ type: "text", label })]).toEqual([label, "asked"]);
});

test("name, id and placeholder count too, in any spelling", () => {
  expect(fieldKind({ name: "api_key" })).toBe("asked");
  expect(fieldKind({ id: "apiKey" })).toBe("asked");
  expect(fieldKind({ name: "card-number" })).toBe("asked");
  expect(fieldKind({ placeholder: "Enter your PIN" })).toBe("asked");
  expect(fieldKind({ id: "x", label: "Tokens" })).toBe("asked");
});

test("a keyword inside a longer name, or followed by a digit, still asks the owner", () => {
  const names = [
    "password2", "newpassword", "txtpassword", "confirmpassword", "cvv2Number", "CVVCode", "PINCode", "pincode", "OTPCode", "otpcode", "IBANNumber",
    "otp1", "ssn1", "SSNLast4", "accesstoken", "authtoken", "clientsecret", "secretkey", "APIToken", "APISecret",
  ];
  for (const name of names) expect([name, fieldKind({ name })]).toEqual([name, "asked"]);
  for (const label of ["CVV2", "CVC2"]) expect([label, fieldKind({ label })]).toEqual([label, "asked"]);
  expect(fieldKind({ id: "CVVCode" })).toBe("asked");
});

test("ordinary fields, and words that only contain a keyword, are plain", () => {
  const plain: FieldInfo[] = [{}, { type: "email", label: "Email" }, { label: "Shipping address" }, { name: "spinner" }, { label: "Hotpot order" }, ...["Shipping", "Typing", "Opinion", "Footprint", "Classname", "Pinterest"].map((label) => ({ label })), { autocomplete: "email" }, { autocomplete: "off" }, { label: "Search" }];
  expect(kinds(plain)).toEqual(plain.map(() => "plain"));
});
