type Play = (key: number) => (() => void) | undefined;

// Only the selected sampler can own the typing keyboard. An unavailable
// Original audition still consumes the key, so it cannot record a note.
let owner: { channel: number; play: Play } | undefined;

export function listenToOriginal(channel: number, play: Play) {
  const binding = { channel, play };
  owner = binding;
  return () => { if (owner === binding) owner = undefined; };
}

export function originalKeys(channel: number) {
  return owner?.channel === channel ? owner.play : undefined;
}
