import { expect, it } from "vitest";
import { bindAction } from "./action";
import { addToast, type Toast } from "./stack";

it("uses the latest target and timer identity, keeping different actions and at most three notices", () => {
  const item = (id: number, label?: string): Toast => ({
    id, message: "same", warn: true, detail: String(id),
    action: label ? bindAction({ label, command: "settings" }) : undefined,
  });
  const first = [item(1), item(2, "a"), item(3, "b")];
  const newest = item(4, "a");
  const next = addToast(first, newest);
  expect(next.map(t => t.id)).toEqual([1, 3, 4]);
  expect(next[2]).toBe(newest);
  expect(addToast(next, item(5, "c")).map(t => t.id)).toEqual([3, 4, 5]);
  expect(addToast(first, item(6)).map(t => t.id)).toEqual([2, 3, 6]);
});
