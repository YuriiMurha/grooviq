import { expect, it, vi } from "vitest";
import { projectReplaced, projectReplacing, projectReplaceFailed } from "../project/replacement";
import { bindAction } from "./action";

it("checks the target again at activation, even before the next render", () => {
  const run = vi.fn();
  const original = {};
  let selected = original;
  const action = bindAction({ command: "saveAs", label: "", current: () => selected === original });
  expect(action.valid()).toBe(true);
  selected = {};
  action.run(run);
  expect(run).not.toHaveBeenCalled();
});

it("a matching target in another project cannot inherit an action", () => {
  const run = vi.fn();
  const action = bindAction({ command: "settings", label: "", current: () => true });
  projectReplacing();
  action.run(run);
  projectReplaced();
  action.run(run);
  expect(run).not.toHaveBeenCalled();
  expect(action.valid()).toBe(false);
});

it("a failed Open leaves the same project and action available", () => {
  const run = vi.fn();
  const action = bindAction({ command: "saveAs", label: "" });
  projectReplacing();
  const validWhileOpening = action.valid();
  const activated = action.run(run);
  projectReplaceFailed();
  expect(validWhileOpening).toBe(true);
  expect(activated).toBe(false);
  expect(run).not.toHaveBeenCalled();
  expect(action.run(run)).toBe(true);
  expect(run).toHaveBeenCalledWith("saveAs");
});
