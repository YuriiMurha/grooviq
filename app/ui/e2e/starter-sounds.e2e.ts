import { expect, soundsFor, test, workspaceReady } from "./fixture";
import type { PlacementRequest } from "../src/api/generated/contract";

test.use({ seed: { files: soundsFor(["Kick", "Hat", "Snare"]) } });

for (const width of [1280, 900]) test("starter sounds yield to a personal folder at " + width, async ({ startupPage: app }) => {
  await app.setViewportSize({ width, height: width === 900 ? 620 : 800 });
  await app.addInitScript(() => {
    document.addEventListener("readystatechange", () => {
      const { __TAURI_INTERNALS__: shell } = window as unknown as { __TAURI_INTERNALS__: {
        invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
      } };
      const invoke = shell.invoke;
      const names = ["Kick", "Hat", "Snare", "Clap", "Rim", "Shaker", "Bass C", "Keys Cm7"];
      const hits = names.map((name, i) => ({ id: (i+1).toString().repeat(32), name: name + ".wav", folder: i < 6 ? "Drums" : "Bass" }));
      const starter = { id: 0, name: "Starter sounds", sounds: hits.length, revision: "7", status: "ready", limits: [], unreadable: 0 };
      const own = { ...starter, id: 1, name: "My kit", sounds: 0 };
      let picked = false;
      let prepared: PlacementRequest | undefined;
      shell.invoke = async (cmd, args) => {
        if (cmd === "library_folders") return { ticket: "0", restoring: false, notice: null, folders: picked ? [own, starter] : [starter] };
        if (cmd === "library_choose") { picked = true; return; }
        if (cmd === "library_search" && args?.root === 0 && args.revision === "7") {
          return { revision: "7", next: null, hits: hits.filter(h => (args.category === "All" || h.folder === args.category) &&
            h.name.toLowerCase().includes(String(args.text).toLowerCase())) };
        }
        if (cmd === "library_describe") return { kind: "audio", seconds: 0.4,
          peaks: Array.from({ length: 64 }, (_, i) => Math.abs(Math.sin(i * 2.7)) * (1 - i / 70)) };
        if (cmd === "library_preview") return;
        if (cmd === "library_prepare_placement") {
          const request = args?.request as PlacementRequest;
          if (request.root !== 0 || request.revision !== "7" || request.id !== hits[0].id) throw "Wrong sound";
          prepared = request;
          return 1;
        }
        if (cmd === "library_commit_placement" && prepared && args?.ticket === 1) {
          const view = await invoke("channel_add", { generation: prepared.generation, path: "/qa/sounds/Kick.wav" });
          return { kind: "sampler", view, pattern: null, undo: await invoke("history_head", { undo: true }) };
        }
        return invoke(cmd, args);
      };
    }, { once: true });
  });
  await app.goto("/");
  await workspaceReady(app);
  if (width === 900) await app.getByRole("button", { name: "Sounds", exact: true }).click();
  const starter = app.getByRole("button", { name: "Starter sounds" });
  await expect(app.getByRole("option", { name: /^Kick/ })).toBeVisible();
  await expect(app.getByRole("button", { name: "Refresh folder" })).toHaveCount(0);
  await starter.click();
  await expect(app.getByRole("menuitem", { name: /Starter sounds/ })).toBeVisible();
  await expect(app.getByRole("menuitem", { name: "Remove from library" })).toHaveCount(0);
  await app.keyboard.press("Escape");
  const search = app.getByRole("textbox", { name: "Search sounds" });
  await app.getByRole("button", { name: "Drums" }).click();
  await search.fill("kick");
  await expect(app.getByRole("option")).toHaveCount(1);
  await app.getByRole("option", { name: /^Kick/ }).click();
  await app.getByRole("button", { name: "Add to rack" }).click();
  await expect(app.getByRole("group", { name: "Kick", exact: true })).toBeVisible();
  await app.getByRole("button", { name: "Add folder" }).click();
  const personal = app.getByRole("button", { name: "My kit" });
  await expect(personal).toBeVisible();
  await expect(search).toHaveValue("");
  await expect(app.getByRole("button", { name: "Refresh folder" })).toBeVisible();
  await personal.click();
  await app.getByRole("menuitem", { name: /Starter sounds/ }).click();
  await expect(starter).toBeVisible();
  await expect(app.getByRole("option", { name: /^Kick/ })).toBeVisible();
});
