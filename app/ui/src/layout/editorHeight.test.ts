import { describe, expect, it } from "vitest";
import { draggedSize, resizeKey, readSize, rememberSize } from "./editorHeight";

describe("editor height", () => {
  const range = { min: 170, max: 249 };

  it("uses the starting height throughout a drag, including after hitting the limit", () => {
    const drag = (distance: number) => draggedSize(range, 193, distance);
    expect(drag(220)).toBe(249);
    expect(drag(-50)).toBe(170);
    expect(drag(7.7)).toBe(201);
    expect(drag(0)).toBe(193);
  });

  it("gives keyboard and pointer the same limits and leaves other keys to the workspace", () => {
    const key = (name: string, shift = false) => resizeKey(range, 245, name, shift, "clientY");
    expect(key("ArrowUp")).toBe(244);
    expect(key("ArrowUp", true)).toBe(235);
    expect(key("ArrowDown")).toBe(246);
    expect(key("ArrowDown", true)).toBe(249);
    expect(key("Home")).toBe(170);
    expect(key("End")).toBe(249);
    expect(key("F7")).toBeNull();
    expect(key("Escape")).toBeNull();
    expect(resizeKey({ min: 215, max: 215 }, 215, "ArrowDown", false, "clientY")).toBe(215);
  });

  it("moves a vertical divider with Left and Right only", () => {
    const key = (name: string, shift = false) => resizeKey(range, 245, name, shift, "clientX");
    expect(key("ArrowLeft", true)).toBe(235);
    expect(key("ArrowRight")).toBe(246);
    expect(key("ArrowUp")).toBeNull();
    expect(key("ArrowDown")).toBeNull();
  });

  it("round trips user sizes independently of the current window and tolerates blocked storage", () => {
    let value = "";
    expect(rememberSize(302, next => { value = next; })).toBe(true);
    expect(readSize(() => value)).toBe(302);
    expect(rememberSize(1.2, next => { value = next; })).toBe(false);
    expect(value).toBe("302");
    const blocked = () => { throw new Error("storage disabled"); };
    expect(readSize(blocked)).toBeNull();
    expect(rememberSize(220, blocked)).toBe(false);
  });

  it.each([null, "", "0", "-2", "2.5", "1e9", "215px", "9007199254740992"])(
    "ignores an unreadable saved size %s", value => expect(readSize(() => value)).toBeNull(),
  );
});
