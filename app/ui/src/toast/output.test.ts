import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import type { AudioEventKind, Output } from "../audio";
import type { Notify } from "./action";
import { reportOutput } from "./output";

it("offers the same Settings action for native startup warnings and live output events", () => {
  const source = readFileSync(new URL("../../../src-tauri/src/events.rs", import.meta.url), "utf8");
  const arms = source.slice(source.indexOf("pub fn from_output("), source.indexOf("pub fn from_health("));
  const output: Output = { id: "1", name: "Speakers (USB)", kind: "speakers", current: false, isDefault: true, sampleRate: 48000 };
  const show = vi.fn<Notify>();
  for (const [kind, live, device, opensSettings] of [
    ["GuardStopped", "guard-stopped", output, true],
    ["Lost", "lost", undefined, true],
    ["Lost", "lost", output, false],
    ["NoDevice", "no-device", undefined, true],
    ["OpenFailed", "open-failed", output, true],
  ] satisfies [string, AudioEventKind, Output | undefined, boolean][]) {
    const tag = device ? "Some" : "None";
    const arm = arms.split("AudioEventKind::" + kind + ",").slice(1).find(part => part.trimStart().startsWith(tag));
    const template = arm?.match(/"([^"]+)"/)?.[1];
    expect(template, kind).toBeTruthy();
    const message = template!.replace("{}", output.name).replace("{error}", "busy (1)");
    show.mockClear();
    reportOutput(show, { id: 1, atMs: 0, level: "warn", message });
    reportOutput(show, { id: 1, kind: live, output: device, message: "live" });
    const expected = opensSettings ? "settings" : undefined;
    expect(show.mock.calls.map(args => args[2]?.command), kind).toEqual([expected, expected]);
  }
});
