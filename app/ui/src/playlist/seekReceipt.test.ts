import { expect, it } from "vitest";
import { createRulerLive, latestAppliedSeekId, seekReceiptSettled } from "./seekReceipt";

it("retains the highest observed receipt when a later frame omits or trails it", () => {
  expect(latestAppliedSeekId(0n, 6n)).toBe(6n);
  expect(latestAppliedSeekId(6n, 0n)).toBe(6n);
  expect(latestAppliedSeekId(6n, 5n)).toBe(6n);
  expect(latestAppliedSeekId(6n, 7n)).toBe(7n);
});

it("settles with the matching or a newer receipt, or at the deadline", () => {
  const receipt = { id: 8n, deadline: 1500 };
  expect(seekReceiptSettled(receipt, 0n, 1499)).toBe(false);
  expect(seekReceiptSettled(receipt, 7n, 1499)).toBe(false);
  expect(seekReceiptSettled(receipt, 8n, 1499)).toBe(true);
  expect(seekReceiptSettled(receipt, 9n, 1499)).toBe(true);
  expect(seekReceiptSettled(receipt, 0n, 1500)).toBe(true);
});

it("wakes only for new positions, advancing receipts and connection boundaries", () => {
  const live = createRulerLive();
  const original = live.current;
  const seen: [number | null, bigint][] = [];
  const stop = live.subscribe(() => seen.push([live.position.current, live.current.appliedSeekId]));
  live.observe(0, 0n);
  for (let i = 0; i < 100; i++) live.observe(0, 0n);
  live.observe(480, 1n);
  live.observe(480, 2n);
  live.observe(480, 0n);
  expect(live.current).toBe(original);
  live.reset();
  expect(live.current).not.toBe(original);
  live.observe(480, 0n);
  stop();
  live.observe(720, 1n);
  expect(seen).toEqual([[0, 0n], [480, 1n], [480, 2n], [null, 0n], [480, 0n]]);
});
