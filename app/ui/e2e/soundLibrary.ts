import type { Page } from "@playwright/test";
import type { PlacementRequest, ProjectView } from "../src/api/generated/contract";

type Probe = { sliceNotes?: number; searched?: number; preparing: boolean; ready: boolean; release?: () => void };
type Shell = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
export type Host = Window & { __TAURI_INTERNALS__: Shell; probe: Probe;
  __grooviqMock: { initialHit(channel: number, pattern: number, step: number): ProjectView };
};

// Supply generated library results to the empty-library mock. Exercise its
// existing rack, Playlist and history commands for the resulting edits.
export async function openLibrary(app: Page, hold?: "prepare" | "description") {
  await app.evaluate(hold => {
    const host = window as unknown as Host;
    const shell = host.__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    const probe = host.probe = { preparing: false, ready: false } as Probe;
    const description = hold === "description" ? new Promise<void>(resolve => { probe.release = resolve; }) : undefined;
    const hits = ["Bell", "Rim"].map((name, i) => ({ id: String(i + 1).repeat(32), name, folder: "" }));
    let request: PlacementRequest;
    let ticket = 0;
    let revision = 1;
    shell.invoke = async (cmd, args) => {
      if (cmd === "library_refresh") { revision++; return; }
      if (cmd === "library_contains") return true;
      if (cmd === "library_folders") return { ticket: "0", restoring: false, notice: null, folders: [
        { id: 1, revision: String(revision), status: "ready", sounds: hits.length, name: "Kit", limits: [], unreadable: 0 },
      ] };
      if (cmd === "library_search") {
        probe.searched = revision;
        const matches = hits.filter(hit => hit.name.toLowerCase().includes(String(args?.text ?? "").toLowerCase()));
        return { revision: String(revision), next: null, hits: args?.category === "All" ? matches : [] };
      }
      if (cmd === "library_describe") {
        await description;
        return { kind: "audio", seconds: 1, peaks: [1] };
      }
      if (cmd === "library_preview") return;
      if (cmd === "library_prepare_placement") {
        request = args?.request as PlacementRequest;
        const { destination } = request;
        if (destination.kind === "swap") {
          const view = await invoke("project_view") as ProjectView;
          if (view.channels.find(c => c.id === destination.channel)?.sampleRevision !== destination.sampleRevision) {
            throw { kind: "samplerChanged" };
          }
          if (probe.sliceNotes && !destination.confirmed) throw { kind: "confirmSwap", notes: probe.sliceNotes };
          if (destination.confirmed !== (probe.sliceNotes ?? 0)) throw { kind: "samplerChanged" };
        }
        probe.preparing = true;
        if (hold === "prepare" && !ticket) await new Promise<void>(resolve => { probe.release = resolve; });
        probe.ready = true;
        return ++ticket;
      }
      if (cmd !== "library_commit_placement") return invoke(cmd, args);
      if (args?.ticket !== ticket) throw new Error("Unexpected ticket");
      const { generation, destination, id } = request;
      const name = hits.find(h => h.id === id)!.name;
      const path = "/qa/sounds/" + name + ".wav";
      if (destination.kind === "clip") {
        const { revision } = await invoke("arrangement_view", { offset: 0, limit: 1 }) as { revision: number };
        const arrangement = await invoke("audio_import", { generation, revision, path, ticket, name,
          track: destination.track, startTick: destination.startTick });
        return { kind: "clip", arrangement, undo: await invoke("history_head", { undo: true }) };
      }
      let view = (destination.kind === "swap"
        ? await invoke("channel_set_sample", { generation, channel: destination.channel, path })
        : await invoke("channel_add", { generation, path })) as ProjectView;
      if (destination.kind === "hit") {
        view = host.__grooviqMock.initialHit(view.channels.at(-1)!.id, destination.pattern, destination.step);
      }
      const pattern = destination.kind === "hit" ? { id: view.pattern.id, name: view.pattern.name,
        steps: view.pattern.steps, revision: view.notesRevision } : null;
      return { kind: "sampler", view, pattern, undo: await invoke("history_head", { undo: true }) };
    };
  }, hold);
  await app.getByRole("button", { name: "Add folder" }).click();
}
