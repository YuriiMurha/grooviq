export type SeekReceipt = Readonly<{ id: bigint; deadline: number }>;

// A later frame can omit the receipt while the IPC reply is still in flight.
export function latestAppliedSeekId(current: bigint, observed: bigint): bigint {
  return observed > current ? observed : current;
}

export function seekReceiptSettled(receipt: SeekReceipt, applied: bigint, now: number): boolean {
  return applied >= receipt.id || now >= receipt.deadline;
}
