import type { Page } from "@playwright/test";
import { isCompactWindow } from "../src/layout/compactWindow";
import { expect } from "./fixture";

/** The new viewport can arrive before the Sounds rail frees up the rack's width. */
export async function resizeWorkspace(page: Page, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport);
  const control = isCompactWindow(viewport.width)
    ? page.getByRole("button", { name: "Sounds", exact: true })
    : page.getByRole("complementary", { name: "Sound browser" });
  await expect(control).toBeVisible();
}
