import { expect, it } from "vitest";
import type { HistoryHead } from "../api/generated/contract";
import { formatValue as formatSampler, samplerParam } from "../devices/sampler/samplerLayout";
import { formatValue as formatSynth, synthParam } from "../devices/synth/synthLayout";
import { historyLabel } from "./historyLabel";

const head: HistoryHead = { token: "1:1:24", pattern: null, channel: 2, value: null, label: "Edit" };

it("uses the instrument's own units for the value being restored", () => {
  for (const [instrument, param, formatted] of [
    ["synth", "filter_cutoff", formatSynth(synthParam("filter_cutoff"), 2400)],
    ["sampler", "cutoff", formatSampler(samplerParam("cutoff"), 2400)],
  ] as const) {
    const value = { kind: "instrument" as const, instrument, values: [{ param, value: 2400 }] };
    expect(historyLabel({ ...head, value })).toContain(formatted);
  }
});

it("a multi-axis label stays within the limit and preserves its numeric targets", () => {
  const values = [{ param: "amp_decay", value: 4500 }, { param: "amp_sustain", value: 0.12 }];
  const label = historyLabel({ ...head, value: { kind: "instrument", instrument: "synth", values } });
  expect(Array.from(label).length).toBeLessThanOrEqual(40);
  for (const { param, value } of values) expect(label).toContain(formatSynth(synthParam(param), value));
});

it("limits long user names by Unicode code point and removes newlines", () => {
  const label = historyLabel({ ...head, value: { kind: "rename", name: "A\n" + "🎧".repeat(55) } });
  expect(Array.from(label)).toHaveLength(40);
  expect(label).not.toContain("\n");
  expect(decodeURIComponent(encodeURIComponent(label))).toBe(label);
});
