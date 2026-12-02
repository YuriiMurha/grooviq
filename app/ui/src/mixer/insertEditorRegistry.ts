import type { ReactElement } from "react";
import type { MixerPanelInsertEditor } from "./MixerPanel";

type InsertEditorContext = Readonly<{ trackName: string; bpm: number; sampleRate: number }>;

export type InsertEditorRegistration = Readonly<{
  effectId: string;
  render: (editor: MixerPanelInsertEditor, context: InsertEditorContext, key: string) => ReactElement;
}>;

export function createInsertEditorRegistry(
  registrations: Readonly<Record<string, InsertEditorRegistration>>,
): ReadonlyMap<string, InsertEditorRegistration["render"]> {
  const editors = new Map<string, InsertEditorRegistration["render"]>();
  const paths = new Map<string, string>();
  for (const path of Object.keys(registrations).sort()) {
    const { effectId, render } = registrations[path];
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
