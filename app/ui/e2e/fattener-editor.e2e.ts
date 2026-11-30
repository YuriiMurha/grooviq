import { expect, test } from "@playwright/test";

test("Fattener retains committed values and cancels stale knob gestures", async ({ page }) => {
  await page.goto("/src/devices/fattener/fixture.html");
  const amount = page.getByRole("slider", { name: "Amount" });
  const picker = page.getByRole("button", { name: /^Factory preset:/ });
  const writes = page.getByLabel("Host writes");
  const hold = page.getByRole("button", { name: "Hold readback" });
  const accept = page.getByRole("button", { name: "Accept write" });
  const refuse = page.getByRole("button", { name: "Refuse write" });
  const wheel = () => amount.dispatchEvent("wheel", { deltaY: -120, cancelable: true, bubbles: true });
  await expect(amount).toHaveAttribute("aria-valuenow", "0");

  await hold.click();
  await amount.press("End");
  await expect(writes).toHaveText("1");
  await expect(accept).toBeEnabled();
  await expect(amount).toHaveAttribute("aria-valuenow", "1");
  await amount.press("Home");
  await expect(writes).toHaveText("1");
  await accept.click();
  await expect(amount).toHaveAttribute("aria-valuenow", "1");

  await amount.press("Home");
  await expect(writes).toHaveText("2");
  await expect(amount).toHaveAttribute("aria-valuenow", "0");
  await refuse.click();
  await expect(amount).toHaveAttribute("aria-valuenow", "1");
  await hold.click();

  await amount.press("Home");
  await expect(writes).toHaveText("3");
  await picker.focus();
  const clockStart = new Date("2026-11-30T12:00:00Z");
  await page.clock.install({ time: clockStart });
  await page.clock.pauseAt(new Date(clockStart.getTime() + 1_000));
  await wheel();
  await expect(amount).toHaveAttribute("aria-valuenow", "0.025");
  await page.keyboard.press("Escape");
  await expect(amount).toHaveAttribute("aria-valuenow", "0");
  await expect(picker).toBeFocused();
  await page.clock.runFor(301);
  await expect(writes).toHaveText("3");

  await wheel();
  await expect(amount).toHaveAttribute("aria-valuenow", "0.025");
  await page.getByRole("button", { name: "Advance revision" }).evaluate((button: HTMLButtonElement) => button.click());
  await expect(amount).toHaveAttribute("aria-valuenow", "0");
  await page.clock.runFor(301);
  await expect(writes).toHaveText("3");
  await wheel();
  await expect(amount).toHaveAttribute("aria-valuenow", "0.025");
  await page.getByRole("button", { name: "Hold host" }).evaluate((button: HTMLButtonElement) => button.click());
  await expect(amount).toHaveAttribute("aria-valuenow", "0");
  await picker.press("Enter");
  await expect(page.getByRole("option", { name: "Soft Body" })).toHaveCount(0);

  await page.getByRole("button", { name: "Hold host" }).click();
  await wheel();
  await page.clock.runFor(301);
  await expect(writes).toHaveText("4");
  await expect(amount).toHaveAttribute("aria-valuenow", "0.025");

  await picker.press("Enter");
  await page.getByRole("option", { name: "Soft Body" }).click();
  await expect(writes).toHaveText("5");
  await expect(amount).toHaveAttribute("aria-valuenow", "0.25");
});
