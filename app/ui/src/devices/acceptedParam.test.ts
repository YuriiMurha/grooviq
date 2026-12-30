import { describe, expect, it } from "vitest";
import { KeyAdjustment } from "../project/keyAdjustment";
import { WheelAdjustment } from "./controls/wheelAdjustment";
import { ParamGestures } from "./paramGestures";
import { editorSink } from "./paramSink";

// Keep the rendered project at 1 for the entire test. Only the accepted view
// advances, as it does between a project_edit reply and the next React commit.
const id = "filter_keytrack";
const range = { min: 0, max: 1, default: 1, curve: "lin" as const, stepped: true };
function harness() {
  const view = (value: number) => ({
    channels: [{ id: 8, kind: "synth" as const, synth: { [id]: value } as Record<string, number>, sampler: {} }],
  });
  const rendered = view(1);
  let accepted = rendered;
  const edits: number[] = [];
  const { sink } = editorSink({
    channel: 8, enqueueLive: work => work(),
    stored: param => rendered.channels[0].synth[param],
    acceptedView: () => accepted,
    apply: async edit => {
      if (edit.kind !== "setInstrumentParam") throw new Error("unexpected edit");
      edits.push(edit.value);
      accepted = view(edit.value);
      return true;
    },
    schedule: () => 1, unschedule: () => {}, sendLive: async () => {}, shown: () => {}, onError: () => {},
  });
  const owner = new ParamGestures(sink);
  const begin = () => owner.begin(id);
  const key = (name: "Home" | "End") => {
    const keys = new KeyAdjustment();
    keys.input(name, false, name === "Home" ? 0 : 1, begin);
    keys.release(name);
  };
  return { owner, begin, key, edits, outside: (value: number) => { accepted = view(value); } };
}

describe("input after engine acceptance and before rendering", () => {
  it.each(["set", "wheel", "held key"])("a %s can return to the last rendered value", async kind => {
    const { owner, edits, begin, key } = harness();
    key("Home");
    await Promise.resolve();
    expect(edits).toEqual([0]);
    if (kind === "set") owner.set(id, 1);
    else if (kind === "wheel") {
      const wheel = new WheelAdjustment();
      wheel.input(range, 0, -100, false, begin);
      wheel.finish();
    } else {
      const keys = new KeyAdjustment();
      keys.input("ArrowUp", false, 0.5, begin);
      keys.input("ArrowUp", true, 1, begin);
      expect(edits).toEqual([0]);
      keys.release("ArrowUp");
    }
    expect(edits).toEqual([0, 1]);
  });

  it("uses a newer preset or Undo even if the previous edit was its own", async () => {
    const { owner, edits, outside, key } = harness();
    key("Home");
    await Promise.resolve();
    outside(1);
    key("Home");
    await Promise.resolve();
    outside(1);
    owner.set(id, 1);
    expect(edits).toEqual([0, 0]);
    outside(0);
    key("End");
    expect(edits).toEqual([0, 0, 1]);
  });
});
