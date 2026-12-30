import { expect, it, vi } from "vitest";
import type { ChannelView, ProjectView } from "../api/project";
import { bindAction } from "../toast/action";
import { damagedAudio, sameSample } from "./audioFiles";

it("a missing sound action follows the sample revision, even if the row and file names match", () => {
  const channel = { id: 2, sampleRevision: "4:2:1", missing: true } as ChannelView;
  const command = vi.fn();
  const view = { channels: [channel] } as ProjectView;
  const action = bindAction({ label: "", command, current: () => sameSample(channel, view) });
  action.run(vi.fn());
  expect(command).toHaveBeenCalledOnce();
  for (const change of [{ id: 3 }, { sampleRevision: "4:2:2" }, { missing: false }]) {
    view.channels = [{ ...channel, ...change }];
    action.run(vi.fn());
  }
  expect(command).toHaveBeenCalledOnce();
});

it("only a corrupt decoder result offers another file", () => {
  expect(damagedAudio('"hat.wav": This sample file is damaged (bad header).', "/folder/hat.wav")).toEqual("“hat.wav” is damaged. Try another copy of the audio file.");
  expect(damagedAudio('Media preparation failed: Decode("This sample file is damaged (EOF).")', "")).toBeDefined();
  for (const reason of ["Cancelled", "Memory", "Decode(large)"]) {
    expect(damagedAudio("Media preparation failed: " + reason, "hat.wav")).toBeUndefined();
  }
});
