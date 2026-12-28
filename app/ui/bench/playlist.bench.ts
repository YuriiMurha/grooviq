import { cpus } from "node:os";
import { writeFile } from "node:fs/promises";
import type { Locator, Page } from "@playwright/test";
import { expect, project, test } from "../e2e/fixture";

type Mode = "direct" | "empty" | "payload";
type Hop = { post: number; queue: number; read: number; total: number };
type Probe = {
  mode: Mode; live: Hop; idleEmpty: Hop; idlePayload: Hop; operation: string;
  releaseToInvoke: number; mock: number; commit: number; endToEnd: number;
  bytes: number; busy: number; uiEffect: number; frames: { at: number; duration: number }[];
};
declare global { interface Window { playlistCommitProbe?: (revision: number, busy: boolean) => void; finishReadbackProbe: () => Promise<Probe> } }

async function instrument(canvas: Locator, mode: Mode) {
  await canvas.evaluate((element, mode) => {
    const shell = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (name: string, ...args: unknown[]) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    let edits = 0, reads = 0, activity = 0, busy = 0;
    let released = 0, invoked = 0, ready = 0, delivered = 0, enabled = 0, request = "";
    let response: unknown;
    let committed = 0;
    window.playlistCommitProbe = (revision, busy) => {
      if (delivered && !busy && !committed && (response as {revision:number}).revision === revision) committed = performance.now();
    };
    const frames: { at: number; duration: number }[] = [];
    const raf = window.requestAnimationFrame;
    window.requestAnimationFrame = cb => raf.call(window, time => {
      const start = performance.now();
      try { cb(time); } finally { frames.push({ at: start, duration: performance.now() - start }); }
    });
    element.addEventListener("pointerup", () => { released = performance.now(); }, { once: true, capture: true });
    const observer = new MutationObserver(() => {
      activity++;
      if (element.getAttribute("aria-disabled") === "false") enabled = performance.now();
      else busy++;
    });
    observer.observe(element, { attributes: true, attributeFilter: ["aria-disabled"] });
    const channel = new MessageChannel();
    const hop = (kind: Mode, value: unknown, accept: (result: unknown, times: Hop) => void) => {
      if (kind === "direct") { accept(value, {post:0, queue:0, read:0, total:0}); return; }
      channel.port1.onmessage = event => {
        const queued = performance.now();
        const data = event.data;
        const end = performance.now();
        accept(kind === "empty" ? value : data, { post: posted - start, queue: queued - posted, read: end - queued, total: end - start });
      };
      const start = performance.now();
      channel.port2.postMessage(kind === "empty" ? null : value);
      const posted = performance.now();
    };
    let live: Hop;
    shell.invoke = (name, ...args) => {
      if (["arrangement_view", "pattern_list", "project_view"].includes(name)) reads++;
      if (name !== "arrangement_edit") return invoke(name, ...args);
      invoked = performance.now(); edits++;
      request = (args[0] as { editsJson: string }).editsJson;
      return invoke(name, ...args).then(value => new Promise(resolve => {
        ready = performance.now();
        hop(mode, value, (result, times) => {
          delivered = performance.now();
          live = times;
          response = result;
          resolve(result);
        });
      }));
    };
    window.finishReadbackProbe = async () => {
      try {
        let stable = 0;
        const deadline = performance.now() + 10_000;
        while (stable < 4) {
          if (performance.now() > deadline) throw new Error("Playlist did not settle");
          const at = activity;
          await new Promise(resolve => raf.call(window, resolve));
          stable = delivered && at === activity && element.getAttribute("aria-disabled") === "false" ? stable + 1 : 0;
        }
        const reply = response as { changed: boolean; status: string; patch?: unknown };
        if (edits !== 1 || reads || !released || invoked < released || ready < invoked || delivered < ready ||
            committed < delivered || (enabled > 0 && enabled < delivered) || reply.status !== "applied" || !reply.changed || !reply.patch) throw new Error(JSON.stringify({ edits,reads,busy,released,invoked,ready,delivered,enabled }));
        const control = (kind: Mode) => new Promise<Hop>(resolve => hop(kind, reply, (copy, times) => {
          if (JSON.stringify(copy) !== JSON.stringify(reply)) throw new Error("payload control changed");
          resolve(times);
        }));
        const idleEmpty = await control("empty");
        const idlePayload = await control("payload");
        return { mode, live, idleEmpty, idlePayload, operation: JSON.parse(request)[0].kind, busy,
          releaseToInvoke: invoked - released, mock: ready - invoked, uiEffect: committed - delivered,
          commit: (enabled || committed) - delivered, endToEnd: (enabled || committed) - released,
          bytes: new TextEncoder().encode(JSON.stringify(reply)).length,
          frames: frames.filter(f => f.at >= ready && f.at < delivered).map(f => ({ ...f, at:f.at-ready })) };
      } finally {
        observer.disconnect();
        delete window.playlistCommitProbe;
        shell.invoke = invoke;
        window.requestAnimationFrame = raf;
        channel.port1.close();
        channel.port2.close();
      }
    };
  }, mode);
}

async function settle(page: Page) {
  await page.evaluate(async () => { for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame); });
}

for (const count of [100, 1_000, 10_000]) for (const channels of [1, 64]) {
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
        for (let sample = -2; sample < 21; sample++) for (let turn = 0; turn < 3; turn++) {
          const mode = (["direct", "empty", "payload"] as const)[(sample + 3 + turn) % 3];
          const y = box.y + 40;
          if (operation === "resize") {
            await app.mouse.click(box.x + bar / 2, y);
            await app.mouse.move(box.x + bar * .75 - 2, y);
            await app.mouse.down();
            await app.mouse.move(box.x + bar - 2, y, { steps: 3 });
          }
          await instrument(canvas, mode);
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
      expect(results).toHaveLength(126);
      await writeFile(testInfo.outputPath("case-" + count + "-" + channels + ".json"),
        JSON.stringify({ cpu: cpus()[0]?.model, browser: browser.version(), count, channels, results }));
    });
  });
}
