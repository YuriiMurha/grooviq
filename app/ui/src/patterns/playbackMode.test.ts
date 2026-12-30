import { invoke } from "@tauri-apps/api/core";
import { expect, test, vi } from "vitest";
import { ProjectCommandQueue } from "../project/pending";
import { applyPlaybackMode, modeDisabled, playbackSelection, type ModeRead } from "./playbackMode";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

type Read = "arrangement_view" | "project_view";

test("the chooser accepts an explicit choice after a failed read but waits for initial loading", () => {
  const idle = { modePending: false, state: { pending: null } };
  expect(modeDisabled({ ...idle, ...playbackSelection(null) })).toBeDefined();
  expect(modeDisabled({ ...idle, ...playbackSelection("unknown") })).toBeUndefined();
  expect(modeDisabled({ ...idle, ...playbackSelection("unknown"), modePending: true })).toBeDefined();
});

function session(...failures: Read[]) {
  const queue = new ProjectCommandQueue();
  const writes: string[] = [];
  const reads: string[] = [];
  const messages: string[] = [];
  let reload = false;
  let playing = "pattern";
  let shown: ModeRead = "pattern";
  let current = true;
  const generation = 7;

  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "arrangement_mode") {
      if (!args || !("mode" in args)) throw new Error("Missing mode");
      playing = String(args.mode);
      writes.push(playing);
      return { generation, status: "applied" };
    }
    reads.push(command);
    if (writes.length && failures[0] === command) {
      failures.shift();
      throw new Error(command);
    }
    if (command === "arrangement_view") return { generation, revision: 1 + writes.length, playMode: playing };
    if (command === "project_view") return { generation, dirty: true };
    throw new Error(command);
  });

  const change = (next: "pattern" | "song") => queue.enqueue(() =>
    applyPlaybackMode(generation, next, () => current, (mode, message, stale) => {
      reload = !!stale;
      shown = mode;
      if (message) messages.push(message);
    }));
  return {
    queue, change, writes, reads, messages, reload: () => reload, mode: () => shown, engine: () => playing,
    replace: () => { current = false; },
  };
}

test.each(["arrangement_view", "project_view"] as const)("after an applied switch a refused %s cannot leave the old mode selected", async failure => {
  const s = session(failure);
  const first = s.change("song");
  const observed = s.queue.enqueue(async () => s.mode(), false);
  await expect(first).resolves.toMatchObject({ generation: 7, dirty: true });
  await expect(observed).resolves.toBe("song");
  expect(s.writes).toEqual(["song"]);
  expect(s.reads.filter(r => r === "arrangement_view")).toHaveLength(3);
  expect(s.reads.filter(r => r === "project_view")).toHaveLength(failure === "project_view" ? 2 : 1);
  expect(s.mode()).toBe(s.engine());
  expect(await s.queue.flush()).toBe(true);
});

test.each(["pattern", "song"] as const)("after two refused mode reads the next explicit choice is %s", async next => {
  const s = session("arrangement_view", "arrangement_view");
  await expect(s.change("song")).resolves.toMatchObject({ dirty: true });
  expect(s.engine()).toBe("song");
  expect(s.mode()).toBe("unknown");
  expect(playbackSelection(s.mode())).toEqual({ mode: null, modeLoading: false });
  expect(playbackSelection(null)).toEqual({ mode: null, modeLoading: true });
  expect(s.messages).toEqual(["arrangement_view"]);
  expect(s.reads.filter(r => r === "arrangement_view")).toHaveLength(3);
  expect(s.writes).toEqual(["song"]);
  expect(await s.queue.flush()).toBe(true);
  await s.change(next);
  expect(s.writes).toEqual(["song", next]);
  expect(s.mode()).toBe(next);
  expect(s.engine()).toBe(next);
});

test("the recovery uses the latest engine mode, even when it differs from the original request", async () => {
  const s = session();
  vi.mocked(invoke).mockResolvedValueOnce({ generation: 7, revision: 1, playMode: "pattern" })
    .mockResolvedValueOnce({ generation: 7, status: "applied" })
    .mockResolvedValueOnce({ generation: 7, playMode: "song" })
    .mockRejectedValueOnce(new Error("Busy"))
    .mockResolvedValueOnce({ generation: 7, playMode: "pattern" })
    .mockResolvedValueOnce({ generation: 7, dirty: true });
  await s.change("song");
  expect(s.mode()).toBe("pattern");
  expect(s.reads).toEqual([]);
});

test("a second failed project read keeps the confirmed mode without publishing a stale project", async () => {
  const s = session("project_view", "project_view");
  await expect(s.change("song")).rejects.toThrow("project_view");
  expect(s.writes).toEqual(["song"]);
  expect(s.mode()).toBe("song");
  expect(await s.queue.flush()).toBe(false);
  await s.change("pattern");
  expect(s.writes).toEqual(["song", "pattern"]);
  expect(s.mode()).toBe("pattern");
});

test("a different project on the initial read prevents the switch", async () => {
  const s = session();
  vi.mocked(invoke).mockResolvedValueOnce({ generation: 8, revision: 1, playMode: "pattern" });
  await expect(s.change("song")).rejects.toThrow("project changed");
  expect(s.writes).toEqual([]);
  expect(s.mode()).toBe("pattern");
});

test("a switch reply from a different project cannot start a readback", async () => {
  const s = session();
  vi.mocked(invoke).mockResolvedValueOnce({ generation: 7, revision: 1, playMode: "pattern" })
    .mockResolvedValueOnce({ generation: 8, status: "applied" });
  await expect(s.change("song")).rejects.toThrow("project changed");
  expect(s.reads).toEqual([]);
  expect(s.mode()).toBe("pattern");
});

test("a stale switch reads the current mode without repeating the write", async () => {
  const s = session();
  const calls = vi.mocked(invoke);
  calls.mockClear();
  calls.mockResolvedValueOnce({ generation: 7, revision: 1, playMode: "pattern" })
    .mockResolvedValueOnce({ generation: 7, status: "refused", message: "Stale arrangement revision; reload arrangement" });
  await expect(s.change("song")).rejects.toThrow();
  expect(s.mode()).toBe("pattern");
  expect(s.reload()).toBe(true);
  expect(calls.mock.calls.map(([cmd]) => cmd)).toEqual(["arrangement_view", "arrangement_mode", "arrangement_view"]);
});

test("a refused switch does not start recovery or change the selection", async () => {
  const s = session();
  vi.mocked(invoke).mockResolvedValueOnce({ generation: 7, revision: 1, playMode: "pattern" })
    .mockResolvedValueOnce({ generation: 7, status: "refused", message: "Busy" });
  await expect(s.change("song")).rejects.toThrow("Busy");
  expect(s.reads).toEqual([]);
  expect(s.mode()).toBe("pattern");
});

test("a different generation in the final project read is not a transient failure", async () => {
  const s = session();
  vi.mocked(invoke).mockResolvedValueOnce({ generation: 7, revision: 1, playMode: "pattern" })
    .mockResolvedValueOnce({ generation: 7, status: "applied" })
    .mockResolvedValueOnce({ generation: 7, playMode: "song" })
    .mockResolvedValueOnce({ generation: 8 });
  await expect(s.change("song")).rejects.toThrow("project changed");
  expect(s.reads).toEqual([]);
  expect(s.mode()).toBe("pattern");
});

test("a replacement during the retry cannot publish even an unknown mode", async () => {
  const s = session();
  vi.mocked(invoke).mockResolvedValueOnce({ generation: 7, revision: 1, playMode: "pattern" })
    .mockResolvedValueOnce({ generation: 7, status: "applied" })
    .mockRejectedValueOnce(new Error("Busy"))
    .mockResolvedValueOnce({ generation: 7, dirty: true })
    .mockImplementationOnce(async () => { s.replace(); throw new Error("Gone"); });
  await expect(s.change("song")).rejects.toThrow("project changed");
  expect(s.mode()).toBe("pattern");
  expect(s.messages).toEqual([]);
});
