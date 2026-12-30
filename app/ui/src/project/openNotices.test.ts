import { expect, it } from "vitest";
import warnings from "../../../../tests/fixtures/missing-sound-warnings.json";
import arrangement from "../../../../tests/fixtures/arrangement-media-replay.json";
import session from "../../../../tests/fixtures/session-replay.json";
import { changedPattern, errorText } from "../api/project";
import { staleArrangement } from "../playlist/refusal";
import { openNotices } from "./openNotices";

it("recognizes the native refusals that trigger readback", () => {
  for (const i of [1, 174, 222]) expect(arrangement.expected[i]).toMatchObject({ ok: { message: staleArrangement } });
  for (const i of [7, 18, 19]) expect(errorText(session.expected[i].reply.error)).toBe(changedPattern);
});

it("groups only missing and undecodable assets, retaining the native explanation", () => {
  const { channel, asset, decode } = warnings;
  const other = "Audio asset 3: its sample is larger than 5 bytes.";
  const result = openNotices([channel, asset, decode, other]);
  expect(result.assets).toEqual(new Set([1, 2]));
  expect(result.detail).toEqual([asset, decode].join(" "));
  expect(result.notices).toEqual([{ message: expect.stringContaining("Kick"), detail: channel }, { message: other }]);
});

it("recognizes channel and file names containing Unicode line separators", () => {
  const name = "Kick\u2028Take";
  const channel = warnings.channel.replace("Kick", name);
  const decode = warnings.decode.replace("broken", name);
  const result = openNotices([channel, decode]);
  expect(result.notices).toEqual([{ message: expect.stringContaining(name), detail: channel }]);
  expect(result.assets).toEqual(new Set([2]));
});
