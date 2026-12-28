import { expect, test } from "vitest";
import effectParams from "../../../../tests/fixtures/effect-params.json";
import type { MixerPanelInsertEditor } from "./MixerPanel";
import {
  builtinInsertEditors,
  createInsertEditorRegistry,
  renderBuiltinInsertEditor,
  type InsertEditorRegistration,
} from "./insertEditorRegistry";

const editor: MixerPanelInsertEditor = {
  detail: {
    effectId: "lofi_colour",
    generation: 1,
    revision: 2,
    track: 3,
    insert: 4,
    active: true,
    params: [],
    preset: null,
    factoryPresets: [],
  },
  pending: false,
  setParams: async () => true,
  applyPreset: async () => true,
  close: () => {},
};
const context = { trackName: "Kick", bpm: 120, timeSignature: { beats: 4, unit: 4 }, sampleRate: 48_000 };
const registration = {
  effectId: "lofi_colour",
  render: () => { throw new Error("Registry construction must not render an editor"); },
} satisfies InsertEditorRegistration;

test("continues to discover the editors migrated from the built-in dispatcher", () => {
  expect([...builtinInsertEditors.keys()]).toEqual(expect.arrayContaining([
    "algorithmic_reverb", "character_delay", "drum_shaper", "fattener", "lofi_colour", "ott",
  ]));
});

test("all discovered editors register an ID from the native effect contract", () => {
  const unknownIds = [...builtinInsertEditors.keys()].filter((id) => !Object.hasOwn(effectParams, id));
  expect(unknownIds).toEqual([]);
});

test("reports the module path and named export when a registration is missing", () => {
  const path = "../devices/broken/registerInsertEditor.tsx";
  expect(() => createInsertEditorRegistry({
    "../devices/a/registerInsertEditor.tsx": registration,
    [path]: undefined,
    "../devices/z/registerInsertEditor.tsx": { ...registration, effectId: "saturation" },
  })).toThrow(/insertEditorRegistration.*\.\.\/devices\/broken\/registerInsertEditor\.tsx/);
});

test("rejects duplicate registrations and reports both paths in sorted order", () => {
  expect(() => createInsertEditorRegistry({ "z.tsx": registration, "a.tsx": registration }))
    .toThrow('Duplicate insert editor "lofi_colour": a.tsx and z.tsx');
});

test("returns null for an unregistered effect", () => {
  const effectId = "unregistered_fixture";
  expect(renderBuiltinInsertEditor({ ...editor, detail: { ...editor.detail, effectId } }, context)).toBeNull();
});

test("keys the editor by generation, track and insert across revisions", () => {
  expect(renderBuiltinInsertEditor(editor, context)?.key).toBe("1:3:4");
  expect(renderBuiltinInsertEditor({ ...editor, detail: { ...editor.detail, revision: 5 } }, context)?.key)
    .toBe("1:3:4");
});
