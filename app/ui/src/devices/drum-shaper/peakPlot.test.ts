import { expect, test } from "vitest";
import { livePeakPlot, peakPlot, peakY } from "./peakPlot";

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

test("places live peaks in a fixed recent window using the time each pair was received", () => {
  const plot = livePeakPlot([
    { time: 1999, peaks: [1, 1] },
    { time: 2000, peaks: [0.1, 1] },
    { time: 3500, peaks: [1, 0.1] },
    { time: 4000, peaks: [0.1, 0.1] },
  ]);
  expect(plot.dry).toEqual("0,32 150,12 200,32");
  expect(plot.processed).toEqual("0,12 150,32 200,32");
});

test("a single live pair only paints the newest edge", () => {
  const plot = livePeakPlot([{ time: 4000, peaks: [0.1, 1] }]);
  expect(plot.dry).toEqual("199,32 200,32");
  expect(plot.processed).toEqual("199,12 200,12");
});
