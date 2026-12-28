import { describe, expect, it } from "vitest";
import type { AutosaveStatus } from "../api/project";
import { autosaveHealth, autosaveProblem } from "./autosaveHealth";

function monitor() {
  const updates: AutosaveStatus[] = [];
  const notices: string[] = [];
  const health = autosaveHealth((value) => updates.push(value), (message) => notices.push(message));
  return { health, updates, notices };
}

describe("autosave health", () => {
  it("announces startup and live reports once until a successful backup", () => {
    const { health, notices, updates } = monitor();
    health.initial({ disabled: null, failure: "disk" });
    health.failed("disk");
    expect(updates).toHaveLength(1);
    health.failed("access");
    health.failed("disk");
    expect(notices).toEqual(["disk", "access"]);
    health.succeeded();
    expect(updates.at(-1)).toEqual({ disabled: null, failure: null });
    health.failed("disk");
    expect(notices).toEqual(["disk", "access", "disk"]);
  });

  it("a late startup read cannot undo a success or replace a newer failure", () => {
    const { health, updates, notices } = monitor();
    health.succeeded();
    health.initial({ disabled: null, failure: "stale" });
    expect(updates).toEqual([]);
    const newer = monitor();
    newer.health.failed("new");
    newer.health.initial({ disabled: null, failure: "old" });
    expect(newer.updates).toEqual([{ disabled: null, failure: "new" }]);
    expect(newer.notices).toEqual(["new"]);
    expect(notices).toEqual([]);
  });

  it("shows a failure only for unsaved edits, and a disabled window even when clean", () => {
    const failed = { disabled: null, failure: "disk" };
    const disabled = { disabled: "locked", failure: null };
    expect(autosaveProblem(failed, true)).toBe("disk");
    expect(autosaveProblem(failed, false)).toBeNull();
    expect(autosaveProblem(disabled, true)).toBe("locked");
    expect(autosaveProblem(disabled, false)).toBe("locked");
  });
});
