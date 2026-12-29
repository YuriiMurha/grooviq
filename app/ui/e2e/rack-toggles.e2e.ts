import { expect, project, soundsFor, test } from "./fixture";

const next = project(["Kick"]);
next.channels[0].solo = true;
test.use({ seed: {
  project: project(["Kick", "Hat"]),
  files: { ...soundsFor(["Kick", "Hat"]), "/qa/other.grooviq": { kind: "project", project: next } },
} });

for (const [label, field] of [["Mute", "mute"], ["Solo", "solo"]] as const) {
  test(`${label} follows both clicks before the queue drains and undoes them individually`, async ({ app, mock }) => {
    const button = app.getByRole("button", { name: `${label} Kick`, exact: true });
    const stored = () => mock.eval<boolean>(`m => m.view().channels[0].${field}`);
    await mock.eval("m => m.holdCommand('project_edit')");
    try {
      await app.getByRole("slider", { name: "Hat volume" }).press("End");
      await expect.poll(async () => (await mock.calls("project_edit")).length).toBe(1);
      await button.click();
      await expect(button).toHaveAttribute("aria-pressed", "true");
      await button.click();
      await expect(button).toHaveAttribute("aria-pressed", "false");
      expect(await stored()).toBe(false);
      expect(await mock.calls("project_edit")).toHaveLength(1);
    } finally { await mock.eval("m => m.releaseCommand('project_edit')"); }

    await expect.poll(async () => (await mock.calls("project_edit")).slice(1).map(call => call.args.edit)).toEqual(
      [true, false].map(value => expect.objectContaining({ kind: "setChannelMix", channel: 1, [field]: value })),
    );
    for (const previous of [true, false]) {
      await app.keyboard.press("ControlOrMeta+z");
      await expect.poll(stored).toBe(previous);
      await expect(button).toHaveAttribute("aria-pressed", String(previous));
    }
    expect((await mock.view()).channels[1].volume).toBe(2);
  });

  test(`${label} keeps the second request visible until its refusal`, async ({ app, mock }) => {
    const button = app.getByRole("button", { name: `${label} Kick`, exact: true });
    await mock.eval("m => m.holdCommand('project_edit')");
    try {
      await button.click();
      await expect(button).toHaveAttribute("aria-pressed", "true");
      await button.click();
      await mock.eval("m => { m.releaseCommand('project_edit'); m.holdCommand('project_edit'); }");
      await expect.poll(async () => (await mock.calls("project_edit")).length).toBe(2);
      expect(await mock.eval<boolean>(`m => m.view().channels[0].${field}`)).toBe(true);
      await expect(button).toHaveAttribute("aria-pressed", "false");
      await mock.eval("m => m.refuseNext('project_edit', 'Queue full')");
    } finally { await mock.eval("m => m.releaseCommand('project_edit')"); }

    await expect(button).toHaveAttribute("aria-pressed", "true");
    expect(await mock.eval<boolean>(`m => m.view().channels[0].${field}`)).toBe(true);
  });
}

test("refusing the first Mute cannot clear a later Mute with the same value", async ({ app, mock }) => {
  const button = app.getByRole("button", { name: "Mute Kick", exact: true });
  await mock.eval("m => m.holdCommand('project_edit')");
  try {
    await button.click();
    await button.press("Enter");
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await mock.eval("m => { m.refuseNext('project_edit', 'Queue full'); m.releaseCommand('project_edit'); m.holdCommand('project_edit'); }");
    await expect.poll(async () => (await mock.calls("project_edit")).length).toBe(2);
    // Let the refusal reach the row while the last two requests are still queued.
    await app.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect((await mock.view()).channels[0].mute).toBe(false);
    await expect(button).toHaveAttribute("aria-pressed", "true");
  } finally { await mock.eval("m => m.releaseCommand('project_edit')"); }
  await expect.poll(async () => (await mock.view()).channels[0].mute).toBe(true);
  expect((await mock.calls("project_edit")).map(c => c.args.edit)).toEqual(
    [true, false, true].map(mute => expect.objectContaining({ kind: "setChannelMix", channel: 1, mute })),
  );
});

test("Solo on two rows is independent and Undo waits for the last click", async ({ app, mock }) => {
  const kick = app.getByRole("button", { name: "Solo Kick", exact: true });
  const hat = app.getByRole("button", { name: "Solo Hat", exact: true });
  const stored = () => mock.eval<boolean[]>("m => m.view().channels.map(c => c.solo)");
  await mock.eval("m => m.holdCommand('project_edit')");
  try {
    await kick.click();
    await hat.click();
    await expect(kick).toHaveAttribute("aria-pressed", "true");
    await expect(hat).toHaveAttribute("aria-pressed", "true");
    expect(await stored()).toEqual([false, false]);
    await app.keyboard.press("ControlOrMeta+z");
    expect(await mock.calls("arrangement_history")).toHaveLength(0);
  } finally { await mock.eval("m => m.releaseCommand('project_edit')"); }

  await expect.poll(async () => (await mock.calls("arrangement_history")).length).toBe(1);
  await expect.poll(stored).toEqual([true, false]);
  await expect(kick).toHaveAttribute("aria-pressed", "true");
  await expect(hat).toHaveAttribute("aria-pressed", "false");
  await app.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(stored).toEqual([true, true]);
  await expect(hat).toHaveAttribute("aria-pressed", "true");
});

test("Open settles the old click and drops input while replacing a channel with the same id", async ({ app, mock }) => {
  const mute = app.getByRole("button", { name: "Mute Kick", exact: true });
  const solo = app.getByRole("button", { name: "Solo Kick", exact: true });
  await mock.eval("m => { m.holdCommand('project_edit'); m.queueDialog('/qa/other.grooviq'); m.holdReply('project_open'); }");
  try {
    await mute.click();
    await expect(mute).toHaveAttribute("aria-pressed", "true");
    await app.keyboard.press("ControlOrMeta+o");
    await app.getByRole("button", { name: "Don't save", exact: true }).click();
    await mock.eval("m => m.releaseCommand('project_edit')");
    await expect.poll(async () => (await mock.view()).path).toBe("/qa/other.grooviq");
    await solo.click();
    await expect(solo).toHaveAttribute("aria-pressed", "false");
  } finally { await mock.eval("m => { m.releaseCommand('project_edit'); m.releaseReply('project_open'); }"); }

  await expect(mute).toHaveAttribute("aria-pressed", "false");
  await expect(solo).toHaveAttribute("aria-pressed", "true");
  expect((await mock.view()).channels[0]).toMatchObject({ mute: false, solo: true });
  expect(await mock.calls("project_edit")).toHaveLength(1);
});
