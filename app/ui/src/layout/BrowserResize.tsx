import { useId, useState, type CSSProperties, type ReactNode } from "react";
import { isCompactWindow } from "./compactWindow";
import { ResizeGrip } from "./EditorResize";
import { browserMinimum, browserWidth, readSize, rememberSize } from "./editorHeight";

const preference = "grooviq.browserWidth";

type Props = { viewport: number; onError: (message: string) => void; children: ReactNode };

export function BrowserResize({ viewport, onError, children }: Props) {
  const id = useId();
  const [saved, setSaved] = useState(() => readSize(() => localStorage.getItem(preference)) ?? browserMinimum);
  const [preview, setPreview] = useState<number | null>(null);
  const narrow = isCompactWindow(viewport);
  const { range, fit, shouldSave } = browserWidth(viewport, saved);
  const width = fit(preview ?? saved);
  const commit = (next: number) => {
    if (!shouldSave(next)) return;
    setSaved(next);
    if (!rememberSize(next, value => localStorage.setItem(preference, value))) {
      onError("Sounds resized for this session. Local storage is unavailable.");
    }
  };
  return <>
    <div id={id} style={{ flex: "none", "--browser-width": narrow ? undefined : width + "px" } as CSSProperties}>
      {children}
    </div>
    {!narrow && <ResizeGrip controls={id} range={range} limits={range} value={width} edge={width}
      axis="clientX" label="Sound browser width"
      hint="Drag to resize Sounds. Use Left and Right for one pixel, Shift for ten. Double-click to reset."
      sizeAt={fit} onPreview={setPreview} onCommit={commit} onReset={() => commit(range.min)} />}
  </>;
}
