import { cpus } from "node:os";
import { writeFile } from "node:fs/promises";
import { expect, test } from "../e2e/fixture";
import { playlistProject } from "./playlistFixture";

test.use({ seed: { project: playlistProject }, keepFrames: false });

test("compare task-separated picker renames", async ({ app, browser }, testInfo) => {
  const rail = app.getByRole("complementary", { name: "Patterns" });
  await expect(rail).toHaveAttribute("aria-busy", "false");
  await app.keyboard.press("F5");
  const playlist = app.getByRole("region", { name: "Playlist", exact: true });
  const canvas = playlist.getByRole("application", { name: "Playlist clips" });
  await expect(canvas).toHaveAttribute("aria-disabled", "false");
  await expect(playlist.getByRole("status")).toHaveText("10000 clips");
  const results = [];
  for (let n = 0; n < 16; n++) {
    await rail.getByRole("button", { name: "Rename", exact: true }).click();
    const name = "Probe " + n;
    await rail.getByRole("textbox", { name: "Pattern name" }).fill(name);
    await rail.evaluate(element => {
      const fixture = window as unknown as {
        __TAURI_INTERNALS__: { invoke: (name: string, ...args: unknown[]) => Promise<unknown> };
        finishProbe: () => Promise<unknown>;
      };
      const shell = fixture.__TAURI_INTERNALS__;
      const invoke = shell.invoke;
      const canvas = document.querySelector(".playlist canvas[aria-disabled]")!;
      const calls: string[] = [];
      let released = 0, pending = 0, activity = 0, railReady = 0, playlistReady = 0, lastReply = 0;
      element.addEventListener("pointerup", () => { released = performance.now(); }, { once: true, capture: true });
      const observe = (node: Element, attribute: string, ready: () => void) => {
        const observer = new MutationObserver(() => {
          activity++;
          if (node.getAttribute(attribute) === "false") ready();
        });
        observer.observe(node, { attributes: true, attributeFilter: [attribute] });
        return observer;
      };
      const railObserver = observe(element, "aria-busy", () => { railReady = performance.now(); });
      const playlistObserver = observe(canvas, "aria-disabled", () => { playlistReady = performance.now(); });
      const channel = new MessageChannel();
      const deliver: (() => void)[] = [];
      channel.port1.onmessage = () => deliver.shift()!();
      shell.invoke = (command, ...args) => {
        if (!["pattern_edit", "pattern_list", "arrangement_view", "project_view"].includes(command)) return invoke(command, ...args);
        calls.push(command);
        pending++; activity++;
        return invoke(command, ...args).then(value => new Promise(resolve => {
          deliver.push(() => { pending--; activity++; lastReply = performance.now(); resolve(value); });
          channel.port2.postMessage(null);
        }));
      };
      fixture.finishProbe = async () => {
        try {
          let quiet = 0;
          const until = performance.now() + 10000;
          while (quiet < 4) {
            if (performance.now() > until) throw new Error("picker did not settle");
            const at = activity;
            await new Promise(requestAnimationFrame);
            quiet = !pending && activity === at && element.getAttribute("aria-busy") === "false" &&
              canvas.getAttribute("aria-disabled") === "false" ? quiet + 1 : 0;
          }
          if (!released || calls.filter(c => c === "pattern_edit").length !== 1) throw new Error("missing release or command");
          return { calls, railMs: railReady ? railReady - released : null,
            settledMs: Math.max(railReady, playlistReady, lastReply) - released };
        } finally {
          railObserver.disconnect(); playlistObserver.disconnect(); shell.invoke = invoke;
          channel.port1.close(); channel.port2.close();
        }
      };
    });
    await rail.getByRole("button", { name: "Save name", exact: true }).click();
    await expect(rail.getByRole("button", { name, exact: true })).toHaveAttribute("aria-current", "true");
    results.push(await app.evaluate(() => (window as unknown as { finishProbe: () => Promise<unknown> }).finishProbe()));
  }
  await writeFile(testInfo.outputPath("playlist-timing.json"), JSON.stringify({ cpu: cpus()[0]?.model, browser: browser.version(), results }));
});
