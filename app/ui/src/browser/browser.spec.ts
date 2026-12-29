import { expect, test } from "@playwright/test";

test("walk a silent library, place the chosen sound and recover from unavailable media", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 480 });
  await page.goto("/src/browser/fixture.html");
  const rack = page.getByRole("region", { name: "Example rack" });
  const before = await rack.boundingBox();
  await page.getByRole("button", { name: "Sounds", exact: true }).click();
  await page.getByRole("option", { name: /Punch_02_G/ }).click();
  await expect(page.getByRole("button", { name: "Stop preview" })).toBeInViewport();
  expect(await rack.boundingBox()).toEqual(before);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(640);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toBeHidden();
  await expect(page.getByRole("status", { name: "Waiting sound" })).toHaveText("Analog_Kick_Tuned_Punch_02_G");
  expect(await rack.boundingBox()).toEqual(before);

  for (const [width, height] of [[1280, 800], [900, 560]]) {
    await page.setViewportSize({ width, height });
    const rail = page.getByRole("button", { name: "Sounds", exact: true });
    await page.goto("/src/browser/fixture.html");
    if (width === 900) await rail.press("Enter");
    const tuned = page.getByRole("option", { name: /Analog_Kick_Tuned_Punch_02_G/ });
    await tuned.click();
    const card = page.getByRole("region", { name: "Preview" });
    await expect(card).toContainText("Analog_Kick_Tuned_Punch_02_G");
    if (width === 1280) {
      await page.setViewportSize({ width: 900, height: 560 });
      await expect(card).toBeHidden();
      await rail.press("Enter");
      await expect(page.getByRole("button", { name: "Play preview" })).toBeVisible();
      await page.setViewportSize({ width, height });
    }
    await page.getByRole("listbox").press("ArrowDown");
    await expect(card).toContainText("Analog_Kick_Tuned_Punch_03_A");
    await page.getByRole("listbox").press("Enter");
    await expect(page.getByRole("status", { name: "Last action" })).toHaveText("Added Analog_Kick_Tuned_Punch_03_A.");

    const last = page.getByRole("status", { name: "Last action" });
    const previous = await last.innerText();
    await page.getByRole("textbox").fill("velvet brush 016");
    await page.getByRole("listbox").getByRole("option").first().click();
    await expect(page.getByRole("button", { name: "Add to rack" })).toBeDisabled();
    await page.getByRole("listbox").press("Enter");
    await expect(last).not.toHaveText(previous);
    await expect(last).toBeInViewport();

    await page.goto("/src/browser/fixture.html?state=empty");
    if (width === 900) await rail.press("Enter");
    await page.getByRole("button", { name: "Add folder" }).press("Enter");
    const list = page.getByRole("listbox", { name: "Sounds" });
    await expect(list.getByRole("option").first()).toBeVisible();
    const refresh = page.getByRole("button", { name: "Refresh folder" });
    await refresh.click();
    await list.press("End");
    await expect(card).toContainText("Clap 00672");
    await expect(page.getByRole("button", { name: "Cancel scan" })).toBeVisible();
    await expect(list).toBeFocused();
    await expect(refresh).toBeVisible();
    await expect(list.getByRole("option", { name: /Kick Air/ })).toBeVisible();
    await expect(list).toBeFocused();
    await expect(card).toContainText("Clap 00672");
    await expect(page.getByRole("button", { name: "Add to rack" })).toBeEnabled();
    await expect(page.getByRole("button", { name: "Stop preview" })).toBeVisible();
    await page.getByRole("button", { name: "New pack 1" }).press("Enter");
    await page.getByRole("menuitem", { name: "Remove from library" }).click();
    await expect(page.getByRole("button", { name: "Add folder" })).toBeFocused();

    await page.goto("/src/browser/fixture.html?names=short&density=" + (width === 900 ? "roomy" : "compact"));
    if (width === 900) await rail.press("Enter");
    const search = page.getByRole("textbox", { name: "Search sounds" });
    if (width === 900) await expect(search).toBeFocused();
    await search.fill("kick dust");
    await expect(list.getByRole("option")).toHaveCount(2);
    await search.press("Enter");
    await expect(card).toContainText("Kick Dust");
    await expect(list).toBeFocused();
    await list.press("ArrowDown");
    await expect(page.getByRole("button", { name: "Stop preview" })).toBeVisible();
    await list.press("Escape");
    if (width === 900) {
      await expect(rail).toBeFocused();
      await expect(list).toBeHidden();
      await rail.press("Enter");
    }
    await expect(page.getByRole("button", { name: "Play preview" })).toBeVisible();
    await expect(page.getByRole("status", { name: "Waiting sound" })).toHaveText("Kick Dust");
    await list.press("Enter");
    await expect(page.getByRole("status", { name: "Last action" })).toHaveText("Added Kick Dust.");
    await expect(list).toBeFocused();
    await list.press("Home");
    await search.fill("no sound here");
    await expect(card).toContainText("Kick Dust");
    await page.getByRole("button", { name: "Clear filters" }).click();
    await expect(search).toBeFocused();
    if (width === 900) {
      await search.press("Enter");
      await page.mouse.click(700, 300);
      await expect(list).toBeHidden();
      await rail.press("Enter");
      await expect(page.getByRole("button", { name: "Play preview" })).toBeVisible();
      await page.getByRole("button", { name: "Add to rack" }).press("Tab");
      await expect(list).toBeHidden();
      await rail.press("Enter");
    }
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
    await expect(page.getByText(/Drive missing/).last()).toBeVisible();
    await page.getByRole("button", { name: "Refresh folder" }).click();
    await page.getByRole("button", { name: "Cancel scan" }).click();
    await expect(page.getByText(/Scan cancelled/).last()).toBeVisible();
    if (width === 900) {
      await page.keyboard.press("Escape");
      await expect(rail).toBeFocused();
      await expect(list).toBeHidden();
    }
  }

  // The narrow overlay takes the first Escape. The next one cancels only
  // preparation, preserving the waiting choice. Once sent, the edit gets Undo.
  for (const width of [1280, 640]) {
    await page.setViewportSize({ width, height: width === 640 ? 480 : 800 });
    for (const phase of ["prepare", "commit"]) {
      await page.goto("/src/browser/fixture.html?names=short&delay=" + phase);
      if (width === 640) await page.getByRole("button", { name: "Sounds", exact: true }).click();
      const last = page.getByRole("status", { name: "Last action" });
      const waiting = page.getByRole("status", { name: "Waiting sound" });
      const list = page.getByRole("listbox");
      const initial = await last.innerText();
      const first = list.getByRole("option").first();
      await first.click();
      const picked = await waiting.innerText();
      const placed = rack.getByText(picked, { exact: true });
      if (phase === "prepare") await page.getByRole("button", { name: "Add to rack" }).dblclick();
      else await list.press("Enter");
      await expect(last).not.toHaveText(initial);
      await expect(last).toContainText(picked);
      if (width === 640) {
        await page.keyboard.press("Escape");
        await expect(list).toBeHidden();
        await expect(last).toContainText(picked);
      }
      await page.keyboard.press("Escape");
      if (phase === "prepare") {
        await expect(last).toHaveText(initial);
        await expect(waiting).toHaveText(picked);
        if (width === 640) await page.getByRole("button", { name: "Sounds", exact: true }).click();
        await list.press("ArrowDown");
        const second = await waiting.innerText();
        expect(second).not.toBe(picked);
        await list.press("Enter");
        await expect(last).toContainText(second);
        await page.evaluate(() => window.dispatchEvent(new Event("release-placement")));
        await expect(waiting).not.toHaveText(second);
        await expect(rack.getByText(second, { exact: true })).toHaveCount(1);
        await expect(placed).toHaveCount(0);
      } else {
        await page.evaluate(() => window.dispatchEvent(new Event("release-placement")));
        const undo = page.getByRole("button", { name: "Undo" });
        await expect(undo).toBeVisible();
        await expect(placed).toHaveCount(1);
        await undo.click();
        await expect(placed).toHaveCount(0);
      }
    }
  }
});
