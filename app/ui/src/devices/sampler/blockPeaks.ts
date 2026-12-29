// The native waveform worker is shared across all open instrument windows.
let worker = Promise.resolve();

export function loadDetail(read: () => Promise<Float32Array>, receive: (peaks: Float32Array | null) => void) {
  let live = true;
  const timer = setTimeout(() => {
    worker = worker.then(async () => {
      if (!live) return;
      const peaks = await read().catch(() => null);
      if (live) receive(peaks);
    });
  }, 100);
  return () => { live = false; clearTimeout(timer); };
}
