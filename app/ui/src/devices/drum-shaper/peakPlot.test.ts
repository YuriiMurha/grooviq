import { expect, test } from "vitest";
import { peakPlot, peakY } from "./peakPlot";

test("uses the same time bins and dBFS scale for both sides of the insert", () => {
  const plot = peakPlot([[0.1, 1], [1, 0.1], [0.1, 0.1]]);
  expect(plot.dry).toEqual("0,32 100,12 200,32");
  expect(plot.processed).toEqual("0,12 100,32 200,32");
  expect(plot.difference).toEqual("0,32 100,12 200,32 200,32 100,32 0,12");
});

test("keeps silence and overs inside the same visible dBFS range", () => {
  expect(peakY(0)).toBe(60);
  expect(peakY(4)).toBe(0);
  expect(peakY(16)).toBe(0);
  expect(peakPlot([[0, 0]]).dry).toEqual("0,60 200,60");
});
