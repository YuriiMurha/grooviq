import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import type { MixerEdit, MixerInsertDetail, MixerSnapshot } from "../src/api/mixer";
import type effectParams from "../../../tests/fixtures/effect-params.json";
import type effectPresets from "../../../tests/fixtures/effect-presets.json";

const params = JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/effect-params.json", import.meta.url), "utf8",
)) as typeof effectParams;
export const presets = (JSON.parse(readFileSync(
  new URL("../../../tests/fixtures/effect-presets.json", import.meta.url), "utf8",
)) as typeof effectPresets).character_delay;
const init = params.character_delay.map(({ default: value }) => Math.fround(value));

export type FixtureWindow = Window & {
  __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };
  __grooviqMock: { calls: { cmd: string; args: Record<string, unknown>; at: number }[] };
  characterDelayFixture: { holdMeter: () => void; releaseMeter: () => void; refuseNext: () => void; meterHeld: boolean };
};

export async function installMixerFixture(page: Page, generation: number) {
  const second = init.map((value, index) => index === 7 ? 0.5 : value);
  const snapshot: MixerSnapshot = {
    generation, revision: 0, routeInputs: [{ track: 0, from: [] }],
    mixer: {
      mode: "routed",
      tracks: [{
        id: 0, name: "Master", output: null, level: { db: 0 }, pan: 0, mute: false, solo: false,
        inserts: [
          { id: 1, device: "character_delay", params: init, preset: null, seed: "0", bypass: false },
          { id: 2, device: "character_delay", params: second, preset: null, seed: "1", bypass: false },
        ],
      }],
      sends: [], sidechains: [], sources: [], nextTrackId: 1, nextInsertId: 3, nextSendId: 1,
    },
    sources: [], effects: ["character_delay"],
    unsupported: {},
  };
  // Keep the Mixer and its guarded owner real. The fixture supplies only native mixer IPC.
  await page.evaluate(({ snapshot, presets }) => {
    const fixture = window as unknown as FixtureWindow;
    const shell = fixture.__TAURI_INTERNALS__;
    const invoke = shell.invoke.bind(shell);
    let revision = snapshot.revision;
    let inserts = snapshot.mixer.tracks[0].inserts;
    let frames = 0;
    let refusal = false;
    let heldMeter: Promise<void> | undefined;
    let release: (() => void) | undefined;
    fixture.characterDelayFixture = {
      meterHeld: false,
      holdMeter: () => { heldMeter = new Promise<void>((resolve) => { release = resolve; }); },
      releaseMeter: () => { release?.(); heldMeter = undefined; },
      refuseNext: () => { refusal = true; },
    };
    const state = () => ({
      ...snapshot, revision,
      mixer: { ...snapshot.mixer, tracks: [{ ...snapshot.mixer.tracks[0], inserts }] },
    });
    shell.invoke = async (command, args = {}, options) => {
      if (!command.startsWith("mixer_")) return invoke(command, args, options);
      fixture.__grooviqMock.calls.push({ cmd: command, args: structuredClone(args), at: performance.now() });
      if (command === "mixer_view") return state();
      if (command === "mixer_meter") return null;
      if (command === "mixer_insert_meter") {
        if (!args.active || args.generation !== snapshot.generation || args.revision !== revision) return null;
        const first = args.insert === 1;
        if (first && heldMeter) {
          fixture.characterDelayFixture.meterHeld = true;
          await heldMeter;
        }
        return { ...args, frames: String(++frames * 64), mixRevision: String(revision),
          before: first ? [0.5, 0.4] : [0.1, 0.05], after: first ? [0.25, 0.2] : [0.01, 0.005] };
      }
      if (command === "mixer_insert_detail") {
        const slot = inserts.find(({ id }) => id === args.insert);
        if (!slot || args.track !== 0 || args.generation !== snapshot.generation || args.revision !== revision) {
          throw new Error("Stale insert detail");
        }
        const detail: MixerInsertDetail = {
          generation: snapshot.generation, revision, track: 0, insert: slot.id, effectId: slot.device,
          params: slot.params, active: !slot.bypass, preset: slot.preset, factoryPresets: Object.keys(presets),
        };
        return { status: "applied", detail };
      }
      if (command !== "mixer_edit") throw new Error(`Unexpected mixer command: ${command}`);
      const request = JSON.parse(String(args.requestJson)) as { generation: number; revision: number; edit: MixerEdit };
      const { edit } = request;
      if (request.generation !== snapshot.generation || request.revision !== revision
        || (edit.kind !== "setInsert" && edit.kind !== "applyPreset") || edit.track !== 0
        || !inserts.some(({ id }) => id === edit.insert)) throw new Error("Stale or unexpected insert edit");
      if (refusal) {
        refusal = false;
        return { status: "refused", state: state(), message: "Fixture refused the insert change.", changed: false, createdIds: [] };
      }
      const paramBank = edit.kind === "setInsert" ? edit.params : presets[edit.preset as keyof typeof presets];
      if (paramBank?.length !== 15) throw new Error("Character Delay requires a full parameter bank");
      inserts = inserts.map(slot => slot.id === edit.insert
        ? { ...slot, params: paramBank.map(Math.fround), preset: edit.kind === "applyPreset" ? edit.preset : null }
        : slot);
      revision++;
      return { status: "applied", state: state(), changed: true, createdIds: [], message: null };
    };
  }, { snapshot, presets });
}
