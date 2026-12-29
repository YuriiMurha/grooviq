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

/** These fixtures change the native snapshot outside normal revision tracking.
 * The next pattern list cannot certify the cached Playlist pages. */
export async function observeNativeChange(mock: Mock) {
  const count = (await mock.calls("arrangement_view")).length;
  const { notesRevision } = await mock.view();
  await mock.eval(`() => {
    const shell = window.__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    shell.invoke = async (command, args) => {
      if (command !== "pattern_list") return invoke(command, args);
      // Restore the previous handler before the page read, including any audio override.
      shell.invoke = invoke;
      const bank = { ...await invoke(command, args) };
      delete bank.playlistChangedAt;
      return bank;
    };
  }`);
  await mock.emit("notes-changed", notesRevision === 0 ? 1 : notesRevision - 1);
  await expect.poll(async () => (await mock.calls("arrangement_view")).length).toBeGreaterThan(count);
}
