import type { Page } from "@playwright/test";
import { expect, project, soundsFor, test, type Mock } from "./fixture";

const scene = project(["Kick"]);
scene.channels[0].frames = 48_000;
scene.channels[0].sampler = { start: 0.1, end: 0.9 };
test.use({ seed: { project: scene, files: soundsFor(["Kick"]) } });

const marker = (app: Page) => app.getByRole("slider", { name: "Kick region start" });
const heard = (mock: Mock) => mock.eval<number>("m => m.state.liveParams.get('1:start')");
const stored = (mock: Mock) => mock.eval<number>("m => m.view().channels[0].sampler.start");

async function drag(app: Page) {
  const box = (await marker(app).boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await app.mouse.move(x, y);
  await app.mouse.down();
  await app.mouse.move(x + 75, y, { steps: 4 });
  await expect.poll(async () => Number(await marker(app).getAttribute("aria-valuenow"))).toBeGreaterThan(0.1);
}

test.beforeEach(async ({ app }) => {
  await app.getByRole("button", { name: "Edit the Kick sampler" }).click();
  await expect(marker(app)).toHaveAttribute("aria-valuenow", "0.1");
  await marker(app).focus();
});

for (const held of ["key", "pointer"]) {
  test(`Start cancellation and an earlier Undo agree after a held ${held}, with Redo intact`, async ({ app, mock }) => {
    await app.keyboard.press("Home");
    await expect.poll(() => stored(mock)).toBe(0);
    // A new history shortcut is blocked during pointer capture. An earlier
    // command can still land while the next gesture is held or settling.
    await mock.eval('m => m.holdCommand("arrangement_history")');
    try {
      await app.keyboard.press("ControlOrMeta+z");
      await expect.poll(async () => (await mock.calls("arrangement_history")).length).toBe(1);
      if (held === "key") {
        await app.keyboard.down("PageUp");
        await expect(marker(app)).toHaveAttribute("aria-valuenow", "0.01");
        await mock.eval('m => m.releaseCommand("arrangement_history")');
        await expect.poll(() => stored(mock)).toBe(0.1);
        await expect.poll(() => heard(mock)).toBeCloseTo(0.01, 5);
      } else {
        await drag(app);
      }
      await app.keyboard.press("Escape");
    } finally {
      if (held === "key") await app.keyboard.up("PageUp");
      else await app.mouse.up();
      await mock.eval('m => m.releaseCommand("arrangement_history")');
    }
    await expect.poll(() => heard(mock)).toBe(0.1);
    await expect(marker(app)).toHaveAttribute("aria-valuenow", "0.1");
    await app.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(() => stored(mock)).toBe(0);
  });
}

for (const refused of [false, true]) {
  test(`cancel keeps a pending Start edit visible until it is ${refused ? "refused" : "accepted"}`, async ({ app, mock }) => {
    await mock.eval('m => m.holdCommand("project_edit")');
    try {
      await app.keyboard.press("Home");
      await expect.poll(async () => (await mock.calls("project_edit")).length).toBe(1);
      await expect(marker(app)).toHaveAttribute("aria-valuenow", "0");
      await drag(app);
      await app.keyboard.press("Escape");
      await expect(marker(app)).toHaveAttribute("aria-valuenow", "0");
      expect(await stored(mock)).toBe(0.1);
      if (refused) await mock.eval('m => m.refuseNext("project_edit", "Queue full")');
    } finally {
      await app.mouse.up();
      await mock.eval('m => m.releaseCommand("project_edit")');
    }
    const expected = refused ? 0.1 : 0;
    await expect.poll(() => heard(mock)).toBe(expected);
    await expect(marker(app)).toHaveAttribute("aria-valuenow", String(expected));
    expect(await stored(mock)).toBe(expected);
  });
}

test("the bank owns trim after a first cut, and a stale page cannot send a parameter", async ({ app, mock }) => {
  const { generation } = await mock.view();
  const request = (param: string, value: number | null, at = generation) => app.evaluate(args => {
    const shell = window as unknown as { __TAURI_INTERNALS__: { invoke(name: string, args: object): Promise<unknown> } };
    return shell.__TAURI_INTERNALS__.invoke("channel_param_live", args);
  }, { generation: at, channel: 1, param, value });
  await request("start", 0.3);
  await mock.eval("m => { m.state.project.channels[0].samplerEdit = true; }");
  for (const [param, expected] of [["start", 0], ["end", 1]] as const) {
    await expect(request(param, 0.4)).rejects.toBeDefined();
    await request(param, null);
    expect(await mock.eval(`m => m.state.liveParams.get('1:${param}')`)).toBe(expected);
  }
  await request("gain", -6);
  await expect(request("gain", null, generation + 1)).rejects.toBeDefined();
  expect(await mock.eval("m => m.state.liveParams.get('1:gain')")).toBe(-6);
});
