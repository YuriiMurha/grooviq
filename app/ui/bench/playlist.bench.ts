import { cpus } from "node:os";
import { writeFile } from "node:fs/promises";
import type { Locator, Page } from "@playwright/test";
import { expect, project, test } from "../e2e/fixture";

type Probe = {
  edits: number; pages: number; patterns: number; projectViews: number; enabled: number;
  pagesAfterEnabled: number; releaseToLastEnabledMs: number; releaseToInvokeMs: number;
  mockCommandMs: number; messageDeliveryMs: number; deliveryToLastEnabledMs: number;
  wireBytes: number; patched: boolean; operation: string;
};
declare global { interface Window { finishReadbackProbe: () => Promise<Probe> } }

// Match #1194's four-idle-frame endpoint. Post the object itself so structured cloning
// and queueing are observed separately from command handling and UI publication.
async function instrument(canvas: Locator) {
  await canvas.evaluate(element => {
    const shell = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (name: string, ...args: unknown[]) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    let pending = 0, activity = 0, edits = 0, pages = 0, patterns = 0, projectViews = 0;
    let released = 0, lastEnabled = 0, enabled = 0, pagesAfterEnabled = 0;
    let invoked = 0, ready = 0, delivered = 0, response: unknown, request = "";
    element.addEventListener("pointerup", () => { released = performance.now(); }, { once: true, capture: true });
    const observer = new MutationObserver(() => {
      activity++;
      if (edits && element.getAttribute("aria-disabled") === "false") {
        enabled++;
        lastEnabled = performance.now();
      }
    });
    observer.observe(element, { attributes: true, attributeFilter: ["aria-disabled"] });
    const channel = new MessageChannel();
    const deliveries: ((value: unknown) => void)[] = [];
    channel.port1.onmessage = event => deliveries.shift()!(event.data);
    shell.invoke = (name, ...args) => {
      if (!["arrangement_edit", "arrangement_view", "pattern_list", "project_view"].includes(name)) return invoke(name, ...args);
      const edit = name === "arrangement_edit";
      if (edit) { invoked = performance.now(); edits++; request = (args[0] as { editsJson: string }).editsJson; }
      if (name === "arrangement_view") { pages++; if (enabled) pagesAfterEnabled++; }
      if (name === "pattern_list") patterns++;
      if (name === "project_view") projectViews++;
      pending++;
      activity++;
      return invoke(name, ...args).then(value => new Promise(resolve => {
        if (edit) ready = performance.now();
        deliveries.push(result => {
          if (edit) { delivered = performance.now(); response = result; }
          pending--; activity++;
          resolve(result);
        });
        channel.port2.postMessage(value);
      }));
    };
    window.finishReadbackProbe = async () => {
      try {
        let stable = 0;
        const deadline = performance.now() + 10_000;
        while (stable < 4) {
          if (performance.now() > deadline) throw new Error("Playlist did not settle");
          const at = activity;
          await new Promise(requestAnimationFrame);
          stable = edits && !pending && at === activity && element.getAttribute("aria-disabled") === "false" ? stable + 1 : 0;
        }
        const reply = response as { changed: boolean; status: string; patch?: unknown };
        if (edits !== 1 || !released || invoked < released || ready < invoked || delivered < ready ||
            lastEnabled < delivered || reply.status !== "applied" || !reply.changed) throw new Error("Missing edit or re-enable");
        return { edits, pages, patterns, projectViews, enabled, pagesAfterEnabled, operation: JSON.parse(request)[0].kind,
          releaseToLastEnabledMs: lastEnabled - released, releaseToInvokeMs: invoked - released,
          mockCommandMs: ready - invoked, messageDeliveryMs: delivered - ready, deliveryToLastEnabledMs: lastEnabled - delivered,
          wireBytes: new TextEncoder().encode(JSON.stringify(reply)).length, patched: Boolean(reply.patch) };
      } finally {
        observer.disconnect();
        shell.invoke = invoke;
        channel.port1.close();
        channel.port2.close();
      }
    };
  });
}

async function settle(page: Page) {
  await page.evaluate(async () => { for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame); });
}

for (const count of [100, 10_000]) for (const channels of [1, 64]) {
  test.describe(`${count} clips and ${channels} channels`, () => {
    const fixture = project(Array.from({ length: channels }, (_, i) => "Synth " + (i + 1)), {}, {
      nextId: 20_000, playMode: "song",
      arrangement: { tracks: Array.from({ length: 128 }, (_, i) => ({ id: i + 100, name: "Track " + i, mute: false, color: 1 })),
        clips: Array.from({ length: count }, (_, i) => ({
          id: 1000 + i, track: 100 + i % 128, name: "Clip " + i, muted: false, startTick: i ? 3840 * (10 + Math.floor(i / 128)) : 960,
          content: { type: "pattern", pattern: 0, offsetTick: 0, lengthTicks: 1920 },
        })), audioAssets: [], loopRegion: null },
    });
    for (const channel of fixture.channels) { channel.kind = "synth"; channel.sample = null; }
    test.use({ seed: { project: fixture }, keepFrames: false });
    test("paired edit and inverse", async ({ app, mock, browser }, testInfo) => {
      await expect(app.getByRole("complementary", { name: "Patterns" })).toHaveAttribute("aria-busy", "false");
      await app.keyboard.press("F5");
      const playlist = app.getByRole("region", { name: "Playlist", exact: true });
      const canvas = playlist.getByRole("application", { name: "Playlist clips" });
      const ready = () => expect(canvas).toHaveAttribute("aria-disabled", "false");
      await ready();
      await expect(canvas).toHaveAttribute("data-renderer", "webgl2");
      await expect(playlist.getByRole("status")).toHaveText(count + " clips");
      const box = (await canvas.boundingBox())!;
      const bar = Number(await playlist.getByRole("slider", { name: "Playlist zoom" }).inputValue());
      expect(box.width).toBeGreaterThan(bar * 2 + 6);
      const state = () => mock.eval<{revision:number; count:number; length:number; last:number; channels:number}>(
        "m => {const clips=m.state.project.arrangement.clips;return {revision:m.workspaceSnapshot().revision,count:clips.length,length:clips[0].content.lengthTicks,last:clips.at(-1).startTick,channels:m.state.project.channels.length}}");
      const initial = await state();
      expect(initial).toMatchObject({ count, channels, length: 1920 });
      const results: Probe[] = [];
      let revision = initial.revision;
      for (const operation of ["resize", "createClip"]) {
        await playlist.getByRole("button", { name: operation === "resize" ? "Select" : "Draw", exact: true }).click();
        for (let sample = -2; sample < 21; sample++) {
          const y = box.y + 40;
          if (operation === "resize") {
            await app.mouse.click(box.x + bar / 2, y);
            await app.mouse.move(box.x + bar * .75 - 2, y);
            await app.mouse.down();
            await app.mouse.move(box.x + bar - 2, y, { steps: 3 });
          }
          await instrument(canvas);
          if (operation === "resize") await app.mouse.up();
          else await app.mouse.click(box.x + 2 * bar + 6, y);
          const probe = await app.evaluate(() => window.finishReadbackProbe());
          expect(probe.operation).toBe(operation);
          const edited = await state();
          expect(edited.revision).toBe(++revision);
          expect(edited).toMatchObject(operation === "resize" ? { count, length: 2880 } : { count: count + 1, last: 7680 });
          if (sample >= 0) results.push(probe);
          await app.keyboard.press("ControlOrMeta+z");
          await expect.poll(state).toEqual({ ...initial, revision: ++revision });
          await ready();
          await settle(app);
          await ready();
          await expect(playlist.getByRole("status")).toHaveText(count + " clips");
        }
      }
      expect(results).toHaveLength(42);
      await writeFile(testInfo.outputPath("case-" + count + "-" + channels + ".json"),
        JSON.stringify({ cpu: cpus()[0]?.model, browser: browser.version(), count, channels, results }));
    });
  });
}
