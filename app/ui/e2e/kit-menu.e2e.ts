import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { installMockTauri } from "./mockTauri";
import { expect, mockSeed, project, test, workspaceReady } from "./fixture";
import { PROD_URL } from "./ports";

const { app: { security: { csp } } } = JSON.parse(
  readFileSync(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
);
const policy = Object.entries(csp).map(([name, value]) => `${name} ${value}`).join("; ");

test.use({ seed: { project: project(["Kick"]) } });

async function underPolicy(page: Page, url: string) {
  const violations: string[] = [];
  await page.exposeFunction("reportViolation", (directive: string) => violations.push(directive));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      (window as Window & { reportViolation?: (name: string) => void }).reportViolation?.(event.effectiveDirective);
    });
  });
  await page.route(url, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": policy } });
  });
  const response = await page.goto(url);
  expect(response?.headers()["content-security-policy"]).toBe(policy);
  return violations;
}

async function spacePlays(page: Page) {
  const play = page.getByRole("button", { name: "Play", exact: true });
  await expect(page.getByRole("menu")).toBeHidden();
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("menu")).toBeHidden();
  await page.keyboard.press("Space");
  await expect(play).toHaveAttribute("aria-pressed", "false");
}

test("production menu passes the first outside click and releases Space on dismissal", async ({ startupPage: page }) => {
  const violations = await underPolicy(page, PROD_URL + "/");
  await workspaceReady(page);
  const title = page.getByRole("button", { name: "QA beat" });
  const first = page.getByRole("menuitem").first();
  await title.click();
  await expect(first).toBeFocused();
  const metronome = page.getByRole("button", { name: "Metronome" });
  await metronome.click();
  await expect(metronome).toHaveAttribute("aria-pressed", "true");
  await spacePlays(page);

  await title.click();
  await expect(first).toBeFocused();
  await title.click();
  await spacePlays(page);

  await title.press("Enter");
  await expect(first).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeFocused();
  await spacePlays(page);
  await title.press("Enter");
  await expect(first).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(title).toBeFocused();
  await spacePlays(page);
  expect(violations).toEqual([]);
});

const popupChunk = /\/assets\/MenuPopup-[^/]+\.js$/;

async function holdPopup(page: Page) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(popupChunk, async (route) => {
    await gate;
    await route.continue();
  });
  const requested = page.waitForRequest(popupChunk);
  await page.goto("/");
  await workspaceReady(page);
  return { release, requested };
}

test("a cold keyboard opening keeps the first navigation key", async ({ startupPage: page }) => {
  const { release, requested } = await holdPopup(page);
  const title = page.getByRole("button", { name: "QA beat" });
  await title.press("Enter");
  await requested;
  await page.keyboard.press("ArrowDown");
  release();
  await expect(page.getByRole("menuitem").nth(1)).toBeFocused();
  await title.click({ button: "right" });
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(title).toBeFocused();
  await spacePlays(page);
});

test("a failed popup load shows one warning and leaves the workspace usable", async ({ page, seed }) => {
  // A deliberately failed script request produces a browser console error.
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(installMockTauri, mockSeed({ ...seed, audioLog: [] }));
  const failed = page.waitForEvent("requestfailed", (request) => popupChunk.test(request.url()));
  await page.route(popupChunk, (route) => route.abort());
  await page.goto("/");
  await workspaceReady(page);
  const title = page.getByRole("button", { name: "QA beat" });
  const warnings = page.getByRole("status", { name: "Messages" }).getByRole("button", { name: "Dismiss" });
  await failed;
  await expect(warnings).toHaveCount(0);
  await title.click();
  await expect(warnings).toHaveCount(1);
  await expect(title).toHaveAttribute("aria-expanded", "false");
  await spacePlays(page);
  await expect(warnings).toHaveCount(1);
  expect(errors).toEqual([]);
});

test("Escape during the opening press and after navigation restores the trigger", async ({ startupPage: app }) => {
  const { release, requested } = await holdPopup(app);
  const title = app.getByRole("button", { name: "QA beat" });
  await title.hover();
  await app.mouse.down();
  const script = await requested;
  await app.keyboard.press("Escape");
  await app.mouse.up();
  release();
  await (await script.response())?.finished();
  await expect(title).toBeFocused();
  await spacePlays(app);

  await title.press("Enter");
  const items = app.getByRole("menuitem");
  await expect(items.first()).toBeFocused();
  await app.keyboard.press("ArrowDown");
  await expect(items.nth(1)).toBeFocused();
  await app.keyboard.press("Home");
  await app.keyboard.press("ArrowUp");
  await expect(items.last()).toBeFocused();
  await app.keyboard.press("Home");
  await expect(items.first()).toBeFocused();
  await app.keyboard.press("Escape");
  await expect(title).toBeFocused();
  await spacePlays(app);
});

test("pointer and keyboard choices run once and return Space to playback", async ({ app, mock }) => {
  const title = app.getByRole("button", { name: "QA beat" });
  const dialogs = () => mock.eval<string[]>("m => m.state.dialogCalls.map(call => call.kind)");
  await title.focus();
  await app.keyboard.down("Enter");
  await expect(app.getByRole("menuitem").first()).toBeFocused();
  await app.keyboard.down("Enter");
  await app.keyboard.down("Enter");
  await app.keyboard.up("Enter");
  await expect(app.getByRole("menu")).toBeVisible();
  expect(await mock.calls("project_new")).toHaveLength(0);
  await app.keyboard.press("Escape");
  await expect(title).toBeFocused();

  await title.click();
  await app.getByRole("menuitem", { name: /^Open/ }).click();
  await expect.poll(dialogs).toEqual(["open"]);
  await expect(title).toBeFocused();
  await spacePlays(app);

  await title.press("Enter");
  await expect(app.getByRole("menuitem").first()).toBeFocused();
  await app.keyboard.type("sav");
  await app.keyboard.press("Enter");
  await expect.poll(dialogs).toEqual(["open", "save"]);
  await spacePlays(app);

  await title.press("Enter");
  await expect(app.getByRole("menuitem").first()).toBeFocused();
  await app.keyboard.press("End");
  await expect(app.getByRole("menuitem", { name: "Settings" })).toBeFocused();
  await app.keyboard.press("ArrowUp");
  const exportWav = app.getByRole("menuitem", { name: /^Export WAV/ });
  await expect(exportWav).toBeFocused();
  await app.keyboard.press("ArrowUp");
  await expect(app.getByRole("menuitem", { name: /^Save as/ })).toBeFocused();
  await app.keyboard.press("Space");
  await expect.poll(dialogs).toEqual(["open", "save", "save"]);
  await spacePlays(app);

  await title.click();
  await exportWav.click();
  const dialog = app.getByRole("dialog", { name: "Export WAV" });
  await expect(dialog).toBeVisible();
  const mod = await app.evaluate(() => /^mac/i.test(navigator.platform) ? "Meta" : "Control");
  await app.keyboard.press(mod + "+o");
  await app.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(title).toBeFocused();
  await spacePlays(app);
  expect(await dialogs()).toEqual(["open", "save", "save"]);

  await title.click();
  await app.getByRole("menuitem").first().click();
  await expect.poll(async () => (await mock.calls("project_new")).length).toBe(1);
  await spacePlays(app);
});

test("a menu inside a native dialog stays clickable and takes only the first Escape", async ({ startupPage: page }) => {
  const violations = await underPolicy(page, "/gallery/index.html?specimen=project.menu");
  await page.getByRole("button", { name: "Try in dialog" }).click();
  const dialog = page.getByRole("dialog");
  const trigger = dialog.getByRole("button", { name: "Gallery project" });
  await trigger.click();
  const disabled = dialog.getByRole("menuitem", { name: "Save" });
  await expect(disabled).toBeDisabled();
  const box = await disabled.boundingBox();
  if (!box) throw new Error("Disabled action is missing");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(dialog.getByRole("menu")).toBeVisible();
  const result = dialog.getByRole("status", { name: "Last action" });
  await expect(result).toHaveText("None");
  await dialog.getByRole("menuitem", { name: "Export" }).click();
  await expect(result).toHaveText("Export");
  await trigger.press("Enter");
  await expect(dialog.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(dialog.getByRole("menu")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(violations).toEqual([]);
});
