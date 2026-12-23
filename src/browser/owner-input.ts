// The owner's own turn at a chat's browser (GitHub issue #109): what the owner
// may send it while they have taken it over, checked the same way at desk's
// route and in the host. Each input reaches the page only as a Playwright call
// on the host's side of the protocol, never as HTML rendered in desk.
// Nothing here answers with, keeps or logs what was typed.
import type { Page } from "playwright-core";
import { z } from "zod";

// What a key press may be; letters, digits and the space come as text.
export const OWNER_KEYS = ["Enter", "Tab", "Shift+Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"] as const;

export const ownerInput = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("click"), x: z.number().int().min(0).max(1279), y: z.number().int().min(0).max(799) }),
  // Typing goes key by key, about 1 ms a character, so it stays short; a paste
  // lands as one insert, as a real paste does, well inside the call's 10 s.
  z.strictObject({ kind: z.literal("text"), text: z.string().min(1).max(1_000) }),
  z.strictObject({ kind: z.literal("paste"), text: z.string().min(1).max(10_000) }),
  z.strictObject({ kind: z.literal("key"), key: z.enum(OWNER_KEYS) }),
  z.strictObject({ kind: z.literal("wheel"), dx: z.number().int().min(-10_000).max(10_000), dy: z.number().int().min(-10_000).max(10_000) }),
  z.strictObject({ kind: z.literal("go"), go: z.enum(["back", "forward", "reload"]) }),
  z.strictObject({ kind: z.literal("open"), url: z.string().min(1).max(4096) }),
]);
export type OwnerInput = z.infer<typeof ownerInput>;
export type PageInput = Extract<OwnerInput, { kind: "click" | "text" | "paste" | "key" | "wheel" }>;

// The keyboard goes to whatever the page has focused, as in a real browser;
// the owner's click is what focuses a field.
export async function onPage(page: Page, input: PageInput): Promise<void> {
  if (input.kind === "click") await page.mouse.click(input.x, input.y);
  else if (input.kind === "text") await page.keyboard.type(input.text);
  else if (input.kind === "paste") await page.keyboard.insertText(input.text);
  else if (input.kind === "key") await page.keyboard.press(input.key);
  else await page.mouse.wheel(input.dx, input.dy);
}
