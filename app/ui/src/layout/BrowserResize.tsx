import { useId, useState, type CSSProperties, type ReactNode } from "react";
import { isCompactWindow } from "./compactWindow";
import { ResizeGrip } from "./EditorResize";
import { draggedSize, readSize, rememberSize } from "./editorHeight";

const preference = "grooviq.browserWidth";
const min = 240;

type Props = { viewport: number; onError: (message: string) => void; children: ReactNode };

export function BrowserResize({ viewport, onError, children }: Props) {
  const id = useId();
  const [saved, setSaved] = useState(() => readSize(() => localStorage.getItem(preference)) ?? min);
  const [preview, setPreview] = useState<number | null>(null);
  const narrow = isCompactWindow(viewport);
  // Reserve the channel controls, 16 minimum-width steps and a classic scrollbar.
  const max = Math.max(min, Math.min(400, Math.floor(viewport / 3), viewport - 760));
  const range = { min, max };
  const fit = (position: number) => draggedSize(range, position, 0);
  const width = fit(preview ?? saved);
  const commit = (next: number) => {
    if (next === fit(saved)) return;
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
      sizeAt={fit} onPreview={setPreview} onCommit={commit} resetWidth={() => commit(min)} />}
  </>;
}
