import { expect, test, vi } from "vitest";
import { ExportChecks } from "./exportChecks";
import { readExportTarget, type ExportTarget } from "./exportTarget";

vi.mock("./exportTarget", async (importOriginal) => ({
  ...await importOriginal<typeof import("./exportTarget")>(),
  readExportTarget: vi.fn(),
}));

const pattern: ExportTarget = { generation: 1, mode: "pattern", id: 2, name: "Break" };
const song: ExportTarget = { generation: 1, mode: "song", revision: 3, bpm: 120, extent: { ticks: 3840, bars: 1, seconds: 2 } };
const current = () => true;
const read = vi.mocked(readExportTarget);

function dialog() {
  const shown: (ExportTarget | null)[] = [];
  const changed = vi.fn();
  const checks = new ExportChecks(target => shown.push(target), () => shown.push(null), changed);
  return { checks, shown, changed };
}

test("a matching check after the picker restores the target cleared by a failed refresh", async () => {
  const { checks, shown } = dialog();
  read.mockResolvedValueOnce(pattern);
  await checks.read(current);
  read.mockResolvedValueOnce(pattern);
  const before = await checks.read(current, pattern);
  read.mockRejectedValueOnce(new Error("Refresh failed"));
  await checks.read(current);
  expect(shown.at(-1)).toBeNull();

  read.mockResolvedValueOnce({ ...pattern });
  expect(checks.confirm(pattern, await checks.read(current, before!))).toBe(true);
  expect(shown.at(-1)).toEqual(pattern);
});

test("a late refresh cannot put the old pattern back after the picker found a song", async () => {
  const { checks, shown } = dialog();
  let release!: (target: ExportTarget) => void;
  read.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  const refresh = checks.read(current);
  read.mockResolvedValueOnce(song);
  await checks.read(current, pattern);
  expect(shown).toEqual([song]);
  release(pattern);
  expect(checks.confirm(pattern, await refresh)).toBe(false);
  expect(shown).toEqual([song]);
});

test("a late failure cannot clear the new target, but a pending read does not hold up an earlier result", async () => {
  const { checks, shown } = dialog();
  let reject!: (error: Error) => void;
  read.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  const stale = checks.read(current);
  read.mockResolvedValueOnce(pattern);
  const first = checks.read(current);
  let release!: (target: ExportTarget) => void;
  read.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  const pending = checks.read(current);
  await first;
  expect(shown).toEqual([pattern]);
  reject(new Error("Old failure"));
  await stale;
  expect(shown).toEqual([pattern]);
  release(song);
  await pending;
  expect(shown).toEqual([pattern, song]);
});

test("a read that outlives the dialog publishes nothing", async () => {
  const { checks, shown } = dialog();
  let active = true;
  read.mockResolvedValueOnce(pattern);
  const check = checks.read(() => active);
  active = false;
  expect(await check).toBeNull();
  expect(shown).toEqual([]);
});

test("a failed check overtaken by a successful refresh reports the target on screen", async () => {
  const { checks, changed } = dialog();
  let reject!: (error: Error) => void;
  read.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  const check = checks.read(current, pattern);
  read.mockResolvedValueOnce(song);
  await checks.read(current);
  reject(new Error("Stale check"));
  expect(checks.confirm(pattern, await check)).toBe(false);
  expect(changed).toHaveBeenCalledWith(song);
});

test("a newer failure keeps retry available even if a stale matching check succeeds", async () => {
  const { checks, shown, changed } = dialog();
  read.mockResolvedValueOnce(pattern);
  await checks.read(current);
  let release!: (target: ExportTarget) => void;
  read.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  const check = checks.read(current, pattern);
  read.mockRejectedValueOnce(new Error("Cannot verify mode"));
  await checks.read(current);
  release(pattern);
  expect(checks.confirm(pattern, await check)).toBe(false);
  expect(changed).not.toHaveBeenCalled();
  expect(shown).toEqual([pattern, null]);
});
