// The native waveform worker is shared across all open instrument windows.
let worker = Promise.resolve();

export function loadDetail<T>(read: (live: () => boolean) => Promise<T>, receive: (peaks: T | null) => void) {
  let live = true;
  const timer = setTimeout(() => {
    worker = worker.then(async () => {
      if (!live) return;
      const peaks = await read(() => live).catch(() => null);
      if (live) receive(peaks);
    });
  }, 100);
  return () => { live = false; clearTimeout(timer); };
}
