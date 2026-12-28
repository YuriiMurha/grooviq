import type { Page } from "@playwright/test";
import { expect, type Mock } from "./fixture";

export const patternChip = (page: Page) => page.getByRole("button", { name: /^Pattern \d+ of \d+ · / });
export const patternList = (page: Page) => page.getByRole("dialog", { name: "Patterns" });

export async function openPatterns(page: Page) {
  const button = patternChip(page);
  await expect(button).toHaveAttribute("aria-busy", "false");
  if (await button.getAttribute("aria-expanded") !== "true") await button.press("ArrowDown");
  const list = patternList(page);
  await expect(list).toBeVisible();
  return list;
}

/** These fixtures change the native snapshot directly. Deliver a late revision
 * notification so the app reads the current view without adding an undo step. */
export async function observeNativeChange(mock: Mock) {
  const count = (await mock.calls("arrangement_view")).length;
  const { notesRevision } = await mock.view();
  await mock.emit("notes-changed", notesRevision === 0 ? 1 : notesRevision - 1);
  await expect.poll(async () => (await mock.calls("arrangement_view")).length).toBeGreaterThan(count);
}
