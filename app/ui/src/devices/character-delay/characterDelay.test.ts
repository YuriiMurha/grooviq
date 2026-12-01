import { describe, expect, it } from "vitest";
import effectParams from "../../../../../tests/fixtures/effect-params.json";
import effectPresets from "../../../../../tests/fixtures/effect-presets.json";
import { CHARACTER_DELAY_DIVISIONS, CHARACTER_DELAY_PARAMS, readCharacterDelayBank } from "./characterDelayParams";
import { echoTimeline, feedbackTone, wetFilterDb } from "./characterDelayModel";

const init = [1, 4, 250, 0.35, 1, 200, 7000, 0.25, 140, 0, 0.35, 0, 0, 0.5, 0];
const detail = (params: unknown = init, effectId = "character_delay") => ({ effectId, params });
const bankWith = (patch: Record<number, number>) => init.map((value, i) => patch[i] ?? value);

describe("Character Delay native bank", () => {
  it("maps SPEC and PARAM_IDS in native slot order", () => {
    expect(CHARACTER_DELAY_PARAMS.map(({ id, min, max, default: initial, stepped }) => ({
      id, min, max, default: initial, stepped,
    }))).toEqual(effectParams.character_delay);
    expect(init).toEqual(effectParams.character_delay.map(({ default: value }) => value));
    expect(init[7]).toBe(0.25);
    expect(CHARACTER_DELAY_PARAMS[8].kind).toBe("host");
    expect(CHARACTER_DELAY_DIVISIONS.map(({ beats }) => beats)).toEqual([
      0.125, 0.25, 0.375, 1 / 3, 0.5, 0.75, 2 / 3, 1, 2,
    ]);
  });

  it("accepts every DSP factory preset without changing its bank", () => {
    for (const [name, bank] of Object.entries(effectPresets.character_delay)) {
      expect(readCharacterDelayBank(detail(bank)), name).toBe(bank);
    }
  });

  it("accepts finite full banks including fractional enum slots and f32 endpoints", () => {
    const bank = bankWith({ 0: 0.75, 1: 3.5, 3: Math.fround(0.95), 4: 0.25, 9: 1.3, 13: Math.fround(0.05) });
    expect(readCharacterDelayBank(detail(bank))).toBe(bank);
    expect(readCharacterDelayBank(detail())).toBe(init);
  });

  it.each([
    { endpoint: "Feedback maximum", index: 3, value: 0.95 },
    { endpoint: "Mod rate minimum", index: 13, value: 0.05 },
  ])("accepts the $endpoint as a decimal from native JSON", ({ index, value }) => {
    const bank = bankWith({ [index]: value });
    expect(readCharacterDelayBank(detail(bank))).toBe(bank);
  });

  it("rejects unavailable or malformed detail as a whole", () => {
    expect(readCharacterDelayBank(null)).toBeNull();
    expect(readCharacterDelayBank(detail(init, "delay"))).toBeNull();
    const sparse = [...init];
    delete sparse[5];
    for (const bank of [null, {}, sparse, [], init.slice(1), [...init, 0], bankWith({ 3: 1 }),
      bankWith({ 5: NaN }), bankWith({ 6: Infinity }), ["1", ...init.slice(1)]]) {
      expect(readCharacterDelayBank(detail(bank))).toBeNull();
    }
  });
});

describe("echo timeline", () => {
  it("uses host tempo in Sync and milliseconds in Free", () => {
    expect(echoTimeline(init, 120, true).repeatMs).toBe(250);
    expect(echoTimeline(init, 80, true).repeatMs).toBe(375);
    expect(echoTimeline(bankWith({ 0: 0.49, 2: 333 }), null, true).repeatMs).toBe(333);
    expect(echoTimeline(bankWith({ 0: 0.5, 1: 3.5 }), 60, true).repeatMs).toBe(500);
    expect(echoTimeline(bankWith({ 1: 8 }), 20, true).repeatMs).toBe(6000);
    expect(echoTimeline(bankWith({ 1: 8 }), 480, true).repeatMs).toBe(300);
  });

  it("waits for valid Sync tempo instead of using the stored BPM slot", () => {
    for (const bpm of [null, undefined, NaN, Infinity, 0, -120]) {
      expect(echoTimeline(init, bpm, true)).toMatchObject({
        status: "waiting-for-tempo", repeatMs: null, echoes: [],
      });
    }
  });

  it("starts on the left, crosses the feedback between channels, and models stereo when disabled", () => {
    const pingPong = echoTimeline(init, 120, true);
    expect(pingPong.echoes.slice(0, 4).map(({ channel }) => channel)).toEqual(["left", "right", "left", "right"]);
    expect(pingPong.echoes.slice(0, 4).map(({ ms }) => ms)).toEqual([250, 500, 750, 1000]);
    const stereo = echoTimeline(bankWith({ 4: 0.49 }), 120, true);
    expect(stereo.echoes.length).toBeGreaterThan(0);
    expect(stereo.echoes.every(({ channel }) => channel === "stereo")).toBe(true);
  });

  it("applies equal-power wet gain once and nominal feedback at each return", () => {
    const { echoes, windowMs } = echoTimeline(init, 120, true);
    expect(windowMs).toBe(2000);
    expect(echoes).toHaveLength(6);
    expect(echoes[0].gain).toBeCloseTo(Math.sin(Math.PI / 8));
    expect(echoes[1].gain / echoes[0].gain).toBeCloseTo(0.35);
    expect(echoes[2].gain / echoes[1].gain).toBeCloseTo(0.35);
    expect(echoes.at(-1)?.ms).toBeLessThanOrEqual(windowMs ?? 0);
  });

  it("shows no wet marks at zero Mix or bypass and only the first echo at zero Feedback", () => {
    expect(echoTimeline(bankWith({ 7: 0 }), 120, true)).toMatchObject({ status: "dry", echoes: [] });
    expect(echoTimeline(init, 120, false)).toMatchObject({ status: "bypassed", echoes: [] });
    expect(echoTimeline(bankWith({ 3: 0, 7: 1 }), 120, true).echoes).toEqual([
      { ms: 250, channel: "left", gain: 1 },
    ]);
  });
});

describe("feedback tone estimate", () => {
  it("shows about -3 dB at each separated cutoff and attenuates both ends", () => {
    const db = (hz: number) => wetFilterDb(hz, 200, 7000, 48000);
    expect(db(200)).toBeCloseTo(-3.01, 2);
    expect(db(7000)).toBeCloseTo(-3.01, 2);
    expect(db(1000)).toBeGreaterThan(-0.1);
    expect(db(20)).toBeLessThan(-39);
    expect(db(18000)).toBeLessThan(-25);
    expect(db(24000)).toBe(-Infinity);
  });

  it("caps the high cut at the native rate limit and keeps a bounded logarithmic sweep", () => {
    const tone = feedbackTone(bankWith({ 5: 2000, 6: 20000 }), 16000);
    expect(tone.sampleRate).toBe(22050);
    expect(tone.highCutHz).toBe(9922.5);
    expect(tone.lowCutHz).toBe(2000);
    expect(tone.maxHz).toBe(11025);
    expect(tone.points).toHaveLength(121);
    expect(tone.points[0].hz).toBe(20);
    expect(tone.points[60].hz).toBeCloseTo(Math.sqrt(20 * 11025));
    expect(tone.points[120].hz).toBe(11025);
    expect(wetFilterDb(9922.5, 2000, 9922.5, 22050)).toBeCloseTo(-3.01, 2);
    expect(feedbackTone(init).sampleRate).toBe(48000);
  });
});
