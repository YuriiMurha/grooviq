import { expect, it } from "vitest";
import { latestAppliedSeekId, seekReceiptSettled } from "./seekReceipt";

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
