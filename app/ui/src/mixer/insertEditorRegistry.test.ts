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
const context = { trackName: "Kick", bpm: 120, sampleRate: 48_000 };

test("discovers the mounted insert editors", () => {
  expect([...builtinInsertEditors.keys()].sort()).toEqual([
    "character_delay", "drum_shaper", "fattener", "lofi_colour", "ott",
  ]);
});

test("all discovered editors register an ID from the native effect contract", () => {
  const unknownIds = [...builtinInsertEditors.keys()].filter((id) => !Object.hasOwn(effectParams, id));
  expect(unknownIds).toEqual([]);
});

test("rejects duplicate registrations and reports both paths in sorted order", () => {
  const registration = {
    effectId: "lofi_colour",
    render: () => { throw new Error("Registry construction must not render an editor"); },
  } satisfies InsertEditorRegistration;
  expect(() => createInsertEditorRegistry({ "z.tsx": registration, "a.tsx": registration }))
    .toThrow('Duplicate insert editor "lofi_colour": a.tsx and z.tsx');
});

test("returns null for a native effect with no mounted editor", () => {
  const effectId = "bitcrusher";
  expect(Object.hasOwn(effectParams, effectId)).toBe(true);
  expect(renderBuiltinInsertEditor({ ...editor, detail: { ...editor.detail, effectId } }, context)).toBeNull();
});

test("keys the editor by generation, track and insert across revisions", () => {
  expect(renderBuiltinInsertEditor(editor, context)?.key).toBe("1:3:4");
  expect(renderBuiltinInsertEditor({ ...editor, detail: { ...editor.detail, revision: 5 } }, context)?.key)
    .toBe("1:3:4");
});
