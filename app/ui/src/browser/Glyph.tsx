// Lucide 1.96.0. Temporary fixture paths pending the shared kit additions.
import { Icon, type IconName } from "../kit/icons";

const glyphs = {
  "audio-waveform": <><path d="M2 13a2 2 0 0 0 2-2V7a2 2 0 0 1 4 0v13a2 2 0 0 0 4 0V4a2 2 0 0 1 4 0v13a2 2 0 0 0 4 0v-4a2 2 0 0 1 2-2" /></>,
  "search": <><path d="m21 21-4.34-4.34" /><circle cx="11" cy="11" r="8" /></>,
  "plus": <><path d="M5 12h14" /><path d="M12 5v14" /></>,
  "play": <><path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" /></>,
  "square": <><rect width="18" height="18" x="3" y="3" rx="2" /></>,
  "refresh-cw": <><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" /><path d="M21 3v5h-5" /><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" /><path d="M8 16H3v5" /></>,
  "cloud": <><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9" /></>,
  "folder-plus": <><path d="M12 10v6" /><path d="M9 13h6" /><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /></>,
};

export function Glyph({ name }: { name: IconName | keyof typeof glyphs }) {
  if (!(name in glyphs)) return <Icon name={name as IconName} />;
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false"
      stroke="currentColor" fill="none" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round">
      {glyphs[name as keyof typeof glyphs]}
    </svg>
  );
}
