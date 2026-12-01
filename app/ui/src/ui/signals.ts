export { subscribeThemeChange } from "../theme/changes";

type PixelRatioListener = (ratio: number) => void;

const DPR_CHECK_INTERVAL_MS = 500;
const pixelRatioListeners = new Set<PixelRatioListener>();
let pixelRatioSource: ReturnType<typeof observePixelRatio> | undefined;

function observePixelRatio(host: Window) {
  let ratio = host.devicePixelRatio || 1;
  let query: MediaQueryList | undefined;
  const armQuery = () => {
    query?.removeEventListener("change", update);
    query = host.matchMedia?.(`(resolution: ${ratio}dppx)`);
    query?.addEventListener("change", update);
  };
  const update = () => {
    const next = host.devicePixelRatio || 1;
    if (next === ratio) return false;
    ratio = next;
    // The old query only reports crossing its previous match.
    armQuery();
    for (const notify of [...pixelRatioListeners]) {
      if (pixelRatioListeners.has(notify)) notify(next);
    }
    return true;
  };
  armQuery();
  host.addEventListener("resize", update);
  // Chromium can change DPR at a fixed viewport size without notifying media queries or observers.
  const timer = setInterval(update, DPR_CHECK_INTERVAL_MS);
  return {
    update,
    get ratio() { return ratio; },
    stop() {
      clearInterval(timer);
      host.removeEventListener("resize", update);
      query?.removeEventListener("change", update);
    },
  };
}

export function subscribePixelRatioChange(listener: PixelRatioListener): () => void {
  const notify = (ratio: number) => listener(ratio);
  const source = pixelRatioSource ??= observePixelRatio(window);
  pixelRatioListeners.add(notify);
  // Refresh for a subscriber that joins between an eventless change and the next check.
  if (!source.update()) notify(source.ratio);
  return () => {
    if (!pixelRatioListeners.delete(notify) || pixelRatioListeners.size > 0) return;
    pixelRatioSource?.stop();
    pixelRatioSource = undefined;
  };
}

const playbackStarts = new Set<() => void>();

export function subscribePlaybackStart(listener: () => void): () => void {
  const notify = () => listener();
  playbackStarts.add(notify);
  return () => { playbackStarts.delete(notify); };
}

export function publishPlaybackStart(): void {
  playbackStarts.forEach((notify) => notify());
}
