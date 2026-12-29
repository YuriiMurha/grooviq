import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { decodeNotes } from "../src/api/notes";
import type { ArrangementReply, AutomationContent } from "../src/api/arrangement";
import { mockSeed, project } from "./fixture";
import { installMockTauri, type MockSeed } from "./mockTauri";

const replay = JSON.parse(readFileSync(new URL("../../../tests/fixtures/session-replay.json", import.meta.url), "utf8")) as {
  steps: { command: string; args: Record<string, unknown> }[];
  expected: unknown[];
};

test("mock replays the real offline Session transcript", async ({ page }) => {
  // The command engine needs a browser, but no React tree, canvas, build or HTTP server.
  await page.evaluate(installMockTauri, mockSeed());
  const actual = await page.evaluate(async (steps) => {
    const invoke = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown> };
    }).__TAURI_INTERNALS__.invoke;
    const results = [];
    for (const step of steps) {
      const reply = await invoke(step.command, step.args).then(
        (ok) => ({ ok }),
        (error: unknown) => ({ error: String(error) }),
      );
      const bytes = await invoke("pattern_notes") as ArrayBuffer;
      results.push({ reply, view: await invoke("project_view"), notes: Array.from(new Uint8Array(bytes)) });
    }
    return results;
  }, replay.steps);
  expect(actual).toEqual(replay.expected);
});

type PointRun = { op: Record<string, unknown> & { content?: { type: string } }; repeats: number; count: number; start: number };
type MediaReply = { ok?: unknown; error?: string };
const mediaReplay = JSON.parse(readFileSync(new URL("../../../tests/fixtures/arrangement-media-replay.json", import.meta.url), "utf8")) as {
  files: Record<string, number[] | null>;
  steps: { command: string; args: Record<string, unknown> & { pointRuns?: PointRun[] } }[];
  expected: MediaReply[];
};

function withoutSerdePosition(reply: MediaReply): MediaReply {
  if (reply.ok && typeof reply.ok === "object" && "message" in reply.ok && typeof reply.ok.message === "string") {
    return { ok: { ...reply.ok, message: reply.ok.message.replace(/ at line \d+ column \d+$/, "") } };
  }
  return reply;
}

test("mock replays offline arrangement media, WFP1 and automation replies", async ({ page }) => {
  const files: MockSeed["files"] = Object.fromEntries(
    Object.entries(mediaReplay.files).map(([path, wav]) => [path, { kind: "sample", wav }]),
  );
  await page.evaluate(installMockTauri, mockSeed({ files }));
  const actual = await page.evaluate(async (steps) => {
    const { invoke } = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (command: string, args: Record<string, unknown>) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    const results = [];
    for (const { command, args: { pointRuns, ...args } } of steps) {
      try {
        if (pointRuns) {
          const operations = pointRuns.flatMap(({ op, repeats, count, start }) => {
            if (count === 0) return Array(repeats).fill(op);
            const points = Array.from({ length: count }, (_, index) => ({ mode: "hold", tick: start + index, value: 0.5 }));
            const operation = op.content?.type === "automation"
              ? { ...op, content: { ...op.content, points } }
              : { ...op, points };
            return Array(repeats).fill(operation);
          });
          args.editsJson = JSON.stringify(operations);
        }
        let ok = await invoke(command, args);
        if (ok instanceof ArrayBuffer) ok = Array.from(new Uint8Array(ok));
        if (command === "project_save_as" || command === "project_new" || command === "channel_add_synth") ok = null;
        if (command === "project_open") ok = (ok as { warnings: string[] }).warnings;
        results.push({ ok });
      } catch (error) {
        results.push({ error: String(error) });
      }
    }
    return results;
  }, mediaReplay.steps);
  expect(actual).toHaveLength(mediaReplay.expected.length);
  for (const [index, step] of mediaReplay.steps.entries()) {
    // The native fixture records serde's line/column suffix. Only the browser comparison
    // ignores it because JSON.parse makes input positions unavailable to the mock.
    expect(actual[index], `Replay step ${index + 1}: ${step.command} ${JSON.stringify(step.args)}`)
      .toEqual(withoutSerdePosition(mediaReplay.expected[index]));
  }
});

test("a seeded automation clip can resize with its decoded curve", async ({ page }) => {
  const content: AutomationContent = {
    type: "automation", target: { type: "channelPan", channel: 1 },
    priority: 4, offsetTick: 0, lengthTicks: 960,
    points: [{ tick: 0, value: 0.1, mode: "hold" }],
  };
  await page.evaluate(installMockTauri, mockSeed({
    project: {
      name: "Automation", bpm: 140, timeSignature: { beats: 4, unit: 4 }, nextId: 5,
      pattern: { id: 0, name: "Pattern 1", steps: 16, swing: 0, notes: [] },
      channels: [{ id: 1, name: "Sampler", color: 0, sample: null, volume: 1, pan: 0, mute: false, solo: false, sampler: {} }],
      arrangement: {
        tracks: [{ id: 2, name: "Pan", color: 0, mute: false }],
        clips: [{ id: 3, track: 2, name: "Pan", startTick: 0, muted: false, content }],
        audioAssets: [], loopRegion: null,
      },
    },
  }));
  const { curve, edit, oversized } = await page.evaluate(async (content) => {
    const { invoke } = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (command: string, args: Record<string, unknown>) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    const stamp = { generation: 0, revision: 0 };
    const curve = await invoke("arrangement_curve", { ...stamp, clip: 3 });
    const edit = await invoke("arrangement_edit", {
      ...stamp, editsJson: JSON.stringify([{
        kind: "resize", clip: 3, startTick: 240, content: { ...content, offsetTick: 240, lengthTicks: 720 },
      }]),
    });
    // The request limit applies during decoding, before the stamp check or any operation.
    const oversized = await invoke("arrangement_edit", {
      ...stamp, revision: 1, editsJson: JSON.stringify([
        { kind: "createClip", track: 2, startTick: 960, name: "Oversized", muted: false,
          content: { ...content, points: Array(16_385).fill(content.points[0]) } },
        // The input limit still applies when the oversized curve would leave no persisted clip.
        { kind: "deleteClip", clip: 5 },
      ]),
    }) as ArrangementReply;
    return { curve, edit, oversized };
  }, content);
  expect(curve).toEqual({ generation: 0, revision: 0, clip: 3, points: [{ tick: 0, value: Math.fround(0.1), mode: "hold" }] });
  expect(edit).toMatchObject({ status: "applied", generation: 0, revision: 1, changed: true, createdIds: [] });
  expect(oversized).toMatchObject({ status: "refused", revision: 1, changed: false });
  expect(oversized.message).toMatch(/^arrangement list limit exceeded/);
});

test("late sampler analysis cannot overwrite an accepted edit after same-name relink", async ({ page }) => {
  const fixture = JSON.parse(readFileSync(new URL("../../../tests/fixtures/sampler-replay.json", import.meta.url), "utf8")) as {
    name: string; level: number; wav: number[]; expected: unknown;
  };
  const path = "/qa/relocated/" + fixture.name;
  const original = "/qa/sounds/" + fixture.name;
  const audio = { kind: "sample" as const, wav: fixture.wav, seconds: (fixture.wav.length - 44) / 96000 };
  await page.evaluate(installMockTauri, mockSeed({
    project: project([fixture.name.slice(0, -4)]), files: { [path]: audio, [original]: audio },
  }));
  const actual = await page.evaluate(async ({ path, level }) => {
    type Reply = import("../src/api/sampler").SamplerReply;
    const { invoke } = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (command: string, args: Record<string, unknown>) => Promise<Reply> };
    }).__TAURI_INTERNALS__;
    const send = (request: import("../src/api/sampler").SamplerRequest) => invoke("sampler_command", { request });
    const view = async () => (await send({ kind: "view", generation: 0, channel: 1 })).state!;
    const target = { channel: 1, stamp: (await view()).trim.stamp };
    const plan = await send({ kind: "plan", target, action: { kind: "level", gain: level } });
    if (plan.result.kind !== "planned") throw new Error("level was not planned");
    const applied = await send({ kind: "apply", target, ticket: plan.result.ticket, decision: "apply" });
    if (applied.result.kind !== "applied") throw new Error("level was not applied");
    const captured = { channel: 1, stamp: applied.state!.trim.stamp };
    const ready = await send({ kind: "prepareAnalysis", target: captured, oneShot: false });
    if (ready.result.kind !== "analysisReady") throw new Error("no ticket");
    const { __grooviqMock: mock } = window as unknown as {
      __grooviqMock: { holdSampler(ticket: string): void; releaseSampler(ticket: string): void };
    };
    mock.holdSampler(ready.result.ticket);
    const late = send({ kind: "analyse", target: captured, ticket: ready.result.ticket });
    await invoke("channel_set_sample", { generation: 0, channel: 1, path });
    const relinked = await view();
    mock.releaseSampler(ready.result.ticket);
    const reply = await late;
    const after = await view();
    return { stale: reply.result.kind, stampChanged: relinked.trim.stamp !== captured.stamp,
      revisionPreserved: after.revision === relinked.revision, level: after.recipe?.level };
  }, { path, level: fixture.level });
  expect(actual).toEqual(fixture.expected);
});

test("the native sampler write fixture changes notes only after accepting the plan", async ({ page }) => {
  const { write } = JSON.parse(readFileSync(new URL("../../../tests/fixtures/sampler-replay.json", import.meta.url), "utf8")) as {
    write: NonNullable<MockSeed["samplerWrite"]>;
  };
  const initial = project(["Loop"], {}, { bpm: 140 });
  initial.channels[0].frames = 24000;
  initial.channels[0].recipe = {
    start: 0, end: 24000, mode: { kind: "slices" }, level: 1, fadeIn: 0, fadeOut: 0, key: null, tempo: null,
    slices: [0, 12000].map((start, i) => ({ start, trigger: start, key: 60 + i,
      settings: { slice: String(i), gain: 1, cents: 0, muted: false, reverse: false, fadeOut: 0 } })),
  };
  await page.evaluate(installMockTauri, mockSeed({ project: initial, samplerWrite: write }));
  const result = await page.evaluate(async () => {
    const { invoke } = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    const send = (request: import("../src/api/sampler").SamplerRequest) =>
      invoke("sampler_command", { request }) as Promise<import("../src/api/sampler").SamplerReply>;
    const bytes = async () => Array.from(new Uint8Array(await invoke("pattern_notes") as ArrayBuffer));
    const { state } = await send({ kind: "view", generation: 0, channel: 1 });
    if (!state) throw new Error("Missing sampler");
    const target = { channel: 1, stamp: state.trim.stamp };
    const plan = await send({ kind: "planWrite", mode: "notes", target, revision: state.revision });
    if (plan.result.kind !== "writePlanned") throw new Error("missing write plan");
    const before = await bytes();
    const commit = { kind: "write", target, ticket: plan.result.ticket, decision: "apply" } as const;
    const applied = await send(commit);
    const replay = await send(commit);
    return { before, after: await bytes(), applied: applied.result.kind, replay: replay.result.kind };
  });
  expect(result.applied).toBe("applied");
  expect(result.replay).toBe("refused");
  expect(decodeNotes(Uint8Array.from(result.before).buffer).notes).toEqual([]);
  expect(decodeNotes(Uint8Array.from(result.after).buffer).notes).toMatchObject(
    write.notes.map(note => ({ ...note, velocity: Math.fround(note.velocity) })),
  );
});
