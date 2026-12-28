import type { ReactElement, RefObject } from "react";
import type { TimeSignature } from "../api/project";
import type { LiveFrame } from "../live/decode";
import type { MixerPanelInsertEditor } from "./MixerPanel";

export type InsertEditorContext = Readonly<{
  trackName: string;
  bpm: number;
  timeSignature?: TimeSignature;
  sampleRate: number;
  latestLive?: RefObject<LiveFrame | null>;
}>;

export type InsertEditorRegistration = Readonly<{
  effectId: string;
  render: (editor: MixerPanelInsertEditor, context: InsertEditorContext, key: string) => ReactElement;
}>;

export function createInsertEditorRegistry(
  registrations: Readonly<Record<string, InsertEditorRegistration | undefined>>,
): ReadonlyMap<string, InsertEditorRegistration["render"]> {
  const editors = new Map<string, InsertEditorRegistration["render"]>();
  const paths = new Map<string, string>();
  for (const path of Object.keys(registrations).sort()) {
    const registration = registrations[path];
    if (registration === undefined) {
      throw new Error(`Missing insertEditorRegistration export in ${path}`);
    }
    const { effectId, render } = registration;
    const previousPath = paths.get(effectId);
    if (previousPath !== undefined) {
      throw new Error(`Duplicate insert editor "${effectId}": ${previousPath} and ${path}`);
    }
    paths.set(effectId, path);
    editors.set(effectId, render);
  }
  return editors;
}

// Keep discovery in the Mixer host. The device boundary forbids globs in device value dependencies.
export const builtinInsertEditors = createInsertEditorRegistry(
  import.meta.glob<InsertEditorRegistration>("../devices/*/registerInsertEditor.tsx", {
    eager: true,
    import: "insertEditorRegistration",
  }),
);

export function renderBuiltinInsertEditor(
  editor: MixerPanelInsertEditor,
  context: InsertEditorContext,
): ReactElement | null {
  const { effectId, generation, track, insert } = editor.detail;
  const render = builtinInsertEditors.get(effectId);
  return render ? render(editor, context, `${generation}:${track}:${insert}`) : null;
}
