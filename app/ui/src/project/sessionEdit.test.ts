import { expect, it } from "vitest";
import { channel, project } from "../test/fakeEngine";
import { resolveSessionEdit } from "./sessionEdit";

const mix = { kind: "changeChannelMix", channel: 7, change: { pan: 0, mute: false } } as const;

it("fills untouched controls by channel id and keeps explicit zero and false", () => {
  const view = project([channel(1, "Kick"), channel(7, "Bass", { volume: 1.4, pan: -1, mute: true, solo: true })]);
  expect(resolveSessionEdit(mix, view, view.generation)).toEqual({
    kind: "setChannelMix", channel: 7, volume: 1.4, pan: 0, mute: false, solo: true,
  });
});

it("drops a removed channel and a reused id from a replacement", () => {
  const view = project([channel(7, "New")]);
  expect(resolveSessionEdit(mix, view, view.generation + 1)).toBeUndefined();
  expect(resolveSessionEdit(mix, project([]), view.generation)).toBeUndefined();
});
