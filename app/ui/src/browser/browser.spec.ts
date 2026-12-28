import { expect, test } from "@playwright/test";

test("walk a silent library, place the chosen sound and recover from unavailable media", async ({ page }) => {
  for (const [width, height] of [[1280, 800], [900, 560]]) {
    await page.setViewportSize({ width, height });
    await page.goto("/src/browser/fixture.html?state=empty");
    const rail = page.getByRole("button", { name: "Sounds", exact: true });
    if (width === 900) await rail.press("Enter");
    await page.getByRole("button", { name: "Add folder" }).press("Enter");
    const list = page.getByRole("listbox", { name: "Sounds" });
    await expect(list.getByRole("option").first()).toBeVisible();

    await page.goto("/src/browser/fixture.html?density=" + (width === 900 ? "roomy" : "compact"));
    if (width === 900) await rail.press("Enter");
    const search = page.getByRole("textbox", { name: "Search sounds" });
    if (width === 900) await expect(search).toBeFocused();
    await search.fill("kick dust");
    await expect(list.getByRole("option")).toHaveCount(2);
    await search.press("ArrowDown");
    await expect(list).toBeFocused();
    await list.press("ArrowDown");
    await expect(page.getByRole("button", { name: "Stop preview" })).toBeVisible();
    await list.press("Escape");
    await expect(page.getByRole("button", { name: "Play preview" })).toBeVisible();
    await expect(page.getByRole("status", { name: "Waiting sound" })).toHaveText("Kick Dust");
    await list.press("Enter");
    await expect(page.getByRole("status", { name: "Last action" })).toHaveText("Added Kick Dust");
    await expect(list).toBeFocused();
    await search.fill("no sound here");
    await page.getByRole("button", { name: "Clear filters" }).click();
    await expect(search).toBeFocused();
    await list.press("End");
    await expect(list.getByRole("option", { selected: true })).toContainText("Clap 40000");
    expect(await list.getByRole("option").count()).toBeLessThan(30);
    await list.press("Home");
    await expect(list.getByRole("option", { selected: true })).toContainText("Kick Air");
    for (const index of [300, 600, 900, 1200, 1500]) {
      await list.evaluate((element, top) => { element.scrollTop = top * element.scrollHeight / 40000; }, index);
      await expect(list.getByRole("option", { name: new RegExp("Kick " + String(index + 1).padStart(5, "0")) })).toBeVisible();
    }
    await expect(list.getByRole("option", { name: /Kick Air/ })).toHaveCount(0);
    await search.fill("kick cloud");
    await list.getByRole("option").first().click();
    await expect(page.getByRole("alert")).toContainText("Download");
    await expect(page.getByRole("button", { name: "Add to rack" })).toBeDisabled();
    await search.fill("");
    await page.getByRole("button", { name: "Bass", exact: true }).click();
    await expect(list.getByRole("option").first()).toContainText("Sub");
    await page.getByRole("button", { name: "Studio pack" }).press("Enter");
    await page.getByRole("menuitem", { name: /External drive/ }).click();
    await expect(page.getByText(/Drive missing/)).toBeVisible();
    await page.getByRole("button", { name: "Refresh folder" }).click();
    await page.getByRole("button", { name: "Cancel scan" }).click();
    await expect(page.getByText(/Scan cancelled/)).toBeVisible();
    if (width === 900) {
      await page.keyboard.press("Escape");
      await expect(rail).toBeFocused();
      await expect(list).toBeHidden();
    }
  }
});
