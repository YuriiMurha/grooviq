import { describe, expect, it } from "vitest";
import { DESIGN_H, DESIGN_W, clampPlacement, containPlacement, deviceViewport, fitScale, initialPlacement, openingPlacement, resizePlacements, type Placement } from "./windowPlacement";

const HINT_BAR_HEIGHT = 32;

describe("device window placement", () => {
  it.each([[1280, 800, 56], [900, 560, 56], [640, 400, 106]])(
    "keeps the transport usable at %i × %i after opening, resizing and dragging a stack",
    (width, height, toolbar) => {
      const area = deviceViewport(width, height, toolbar, HINT_BAR_HEIGHT);
      if (width >= 900) expect(area.scale).toBe(1);
      const stack: Placement[] = [];
      for (let i = 0; i < 4; i++) stack.push(openingPlacement(stack, area));
      const resized = resizePlacements([{ x: 200, y: 120 }, { x: 300, y: 220 }], area);
      for (const rect of [...stack, ...resized]) {
        expect(area.top + rect.y).toBeGreaterThanOrEqual(toolbar);
        expect(area.top + rect.y + area.frameHeight * area.scale).toBeLessThanOrEqual(height - HINT_BAR_HEIGHT);
        expect(rect.x + DESIGN_W * area.scale).toBeLessThanOrEqual(width);
      }
      const dragged = clampPlacement({ x: 10, y: -100 }, area.w, area.h, area.scale);
      expect(area.top + dragged.y).toBe(toolbar);
    },
  );

  it("never scales above the design size", () => {
    expect(fitScale(1920, 1080, HINT_BAR_HEIGHT)).toBe(1);
  });

  it("draws at design size at the supported minimum", () => {
    expect(fitScale(900, 560, HINT_BAR_HEIGHT)).toBe(1);
  });

  it("scales down below the supported minimum width", () => {
    expect(fitScale(890, 560, HINT_BAR_HEIGHT)).toBeCloseTo(870 / 880, 6);
  });

  it("scales down when the usable height limits the fit", () => {
    expect(fitScale(900, 550, HINT_BAR_HEIGHT)).toBeCloseTo(510 / 520, 6);
  });

  it("centres the first editor above the hint bar at the supported minimum", () => {
    expect(initialPlacement(900, 560, 1, 0, HINT_BAR_HEIGHT)).toEqual({ x: 10, y: 4 });
  });

  it("opens four editors at distinct contained positions at the supported minimum", () => {
    const width = 900;
    const height = 560;
    const scale = fitScale(width, height, HINT_BAR_HEIGHT);
    const placements = [0, 1, 2, 3].map((index) => initialPlacement(width, height, scale, index, HINT_BAR_HEIGHT));
    expect(placements).toEqual([{ x: 10, y: 4 }, { x: 20, y: 8 }, { x: 0, y: 8 }, { x: 10, y: 8 }]);
    for (const placement of placements) {
      expect(placement.x).toBeGreaterThanOrEqual(0);
      expect(placement.y).toBeGreaterThanOrEqual(0);
      expect(placement.x + DESIGN_W * scale).toBeLessThanOrEqual(width);
      expect(placement.y + DESIGN_H * scale).toBeLessThanOrEqual(height - HINT_BAR_HEIGHT);
    }
    expect(new Set(placements.map(({ x, y }) => `${x},${y}`)).size).toBe(placements.length);
  });

  it("keeps a title-bar strip for the first four openings across compact sizes", () => {
    const sizes = [
      ...Array.from({ length: 501 }, (_, i) => [900 + i, 560]),
      ...Array.from({ length: 341 }, (_, i) => [900, 560 + i]),
    ];
    for (const [width, height] of sizes) {
      const scale = fitScale(width, height, HINT_BAR_HEIGHT);
      const placements = [0, 1, 2, 3].map((i) => initialPlacement(width, height, scale, i, HINT_BAR_HEIGHT));
      const stack: Placement[] = [];
      for (const placement of placements) {
        const next = openingPlacement(stack, { w: width, h: height, scale, frameHeight: DESIGN_H, reserveBottom: HINT_BAR_HEIGHT });
        expect(next, `${width}×${height}`).toEqual(placement);
        stack.push(next);
      }
      for (const [i, { x, y }] of placements.entries()) {
        const above = placements.slice(i + 1);
        const hasStrip = above.every((p) => p.y >= y + 4) ||
          above.every((p) => p.x >= x + 10) || above.every((p) => p.x <= x - 10);
        expect(hasStrip, `${width}×${height}, editor ${i + 1}`).toBe(true);
      }
    }
  });

  it.each([
    { width: 1280, height: 570, positions: [{ x: 200, y: 9 }, { x: 224, y: 18 }, { x: 248, y: 18 }, { x: 272, y: 18 }] },
    { width: 1920, height: 560, positions: [{ x: 520, y: 4 }, { x: 544, y: 8 }, { x: 568, y: 8 }, { x: 592, y: 8 }] },
  ])("keeps the diagonal when the viewport is wide but shallow at $width × $height", ({ width, height, positions }) => {
    const scale = fitScale(width, height, HINT_BAR_HEIGHT);
    expect([0, 1, 2, 3].map((i) => initialPlacement(width, height, scale, i, HINT_BAR_HEIGHT))).toEqual(positions);
  });

  it("wraps when the supplied scale leaves room on only one axis, then falls back", () => {
    const place = (index: number) => initialPlacement(DESIGN_W, DESIGN_H + HINT_BAR_HEIGHT + 2, 1, index, HINT_BAR_HEIGHT);
    expect([place(0), place(1), place(2)]).toEqual([{ x: 0, y: 1 }, { x: 0, y: 2 }, { x: 0, y: 0 }]);
    expect(place(3)).toEqual(place(1));
  });

  it("a_dragged_window_stays_reachable", () => {
    const p = clampPlacement({ x: -5000, y: -40 }, 1280, 800, 1);
    expect(p.x + DESIGN_W).toBeGreaterThanOrEqual(80);
    expect(p.y).toBe(0);
    const q = clampPlacement({ x: 5000, y: 5000 }, 1280, 800, 1);
    expect(q.x).toBeLessThanOrEqual(1280 - 80);
    expect(q.y).toBeLessThanOrEqual(800 - 80);
  });

  it.each([
    { width: 900, height: 560 },
    { width: 901, height: 561 },
    { width: 1279, height: 799 },
  ])("contains new cascades at $width × $height", ({ width, height }) => {
    const scale = fitScale(width, height, HINT_BAR_HEIGHT);
    for (const index of [0, 1, 2, 40]) {
      const placement = initialPlacement(width, height, scale, index, HINT_BAR_HEIGHT);
      expect(placement.x).toBeGreaterThanOrEqual(0);
      expect(placement.y).toBeGreaterThanOrEqual(0);
      expect(placement.x + DESIGN_W * scale).toBeLessThanOrEqual(width);
      expect(placement.y + DESIGN_H * scale).toBeLessThanOrEqual(height - HINT_BAR_HEIGHT);
    }
  });

  it("anchors new windows when the minimum physical size cannot fit", () => {
    expect(initialPlacement(100, 80, fitScale(100, 80, HINT_BAR_HEIGHT), 3, HINT_BAR_HEIGHT)).toEqual({ x: 0, y: 0 });
    expect(initialPlacement(1000, 80, fitScale(1000, 80, HINT_BAR_HEIGHT), 3, HINT_BAR_HEIGHT)).toEqual({ x: 462, y: 0 });
  });

  it("windows_open_centred_then_cascade", () => {
    const first = initialPlacement(1280, 800, 1, 0, HINT_BAR_HEIGHT);
    expect(first).toEqual({ x: (1280 - DESIGN_W) / 2, y: (800 - HINT_BAR_HEIGHT - DESIGN_H) / 2 });
    expect(initialPlacement(1280, 800, 1, 1, HINT_BAR_HEIGHT)).toEqual({ x: first.x + 24, y: first.y + 24 });
    expect(initialPlacement(1280, 800, 1, 7, HINT_BAR_HEIGHT)).toEqual({ x: first.x + 168, y: 248 });
  });
});

describe("resize containment", () => {
  it("contains retained and cascaded positions at the supported minimum", () => {
    const s = fitScale(900, 560, HINT_BAR_HEIGHT);
    for (const x of [-800, 200, 520, 2000]) {
      const p = containPlacement({ x, y: 320 }, 900, 560, s, HINT_BAR_HEIGHT);
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.x + DESIGN_W * s).toBeLessThanOrEqual(900);
      expect(p.y + DESIGN_H * s).toBeLessThanOrEqual(528);
    }
  });
  it("anchors impossible fits at the reachable top left", () => {
    expect(containPlacement({ x: 200, y: 200 }, 100, 80, fitScale(100, 80, HINT_BAR_HEIGHT), HINT_BAR_HEIGHT)).toEqual({ x: 0, y: 0 });
  });
});

describe("placement with an existing stack", () => {
  const view = (w: number, h: number) => ({
    w, h, frameHeight: DESIGN_H, reserveBottom: HINT_BAR_HEIGHT, scale: fitScale(w, h, HINT_BAR_HEIGHT),
  });

  it.each([
    { w: 900, h: 800, bottom: 240, y: 244 },
    { w: 1280, h: 800, bottom: 136, y: 140 },
    { w: 1280, h: 800, bottom: 210.5, y: 215 },
    { w: 1280, h: 800, bottom: 720, y: 248 },
    { w: 1680, h: 1050, bottom: 136, y: 249 },
    { w: 1680, h: 1050, bottom: 470, y: 474 },
    { w: 1680, h: 1050, bottom: 920, y: 498 },
  ])("opens below a row ending at $bottom or as low as possible at $w × $h", ({ w, h, bottom, y }) => {
    expect(openingPlacement([], view(w, h), bottom)).toEqual({ x: (w - DESIGN_W) / 2, y });
  });

  it("uses the original centre for an opening without a rack row", () => {
    expect(openingPlacement([], view(1280, 800))).toEqual({ x: 200, y: 124 });
  });

  it.each([900, 960])("keeps the short cascade unchanged at %i × 560 even with a rack row", width => {
    const stack: Placement[] = [];
    for (const bottom of [148, 194, 240, 286]) {
      const next = openingPlacement(stack, view(width, 560), bottom);
      expect(next).toEqual(initialPlacement(width, 560, 1, stack.length, HINT_BAR_HEIGHT));
      stack.push(next);
    }
  });

  it.each([
    { w: 1280, h: 800, rows: [148, 194, 240, 286] },
    { w: 1680, h: 1050, rows: [540, 586, 632, 678] },
    { w: 900, h: 800, rows: [610, 148, 530, 194] },
    { w: 901, h: 1024, rows: [447, 412, 633, 803] },
  ])(
    "keeps four title bars reachable when opening from different rows at $w × $h", ({ w, h, rows }) => {
      const viewport = view(w, h);
      const stack: Placement[] = [];
      for (const bottom of rows) {
        stack.push(openingPlacement(stack, viewport, bottom));
      }
      for (const [i, place] of stack.entries()) {
        const above = stack.slice(i + 1);
        expect(above.every(p => p.y >= place.y + 4) || above.every(p => p.x >= place.x + 10)
          || above.every(p => p.x <= place.x - 10)).toBe(true);
        expect(place.y + DESIGN_H).toBeLessThanOrEqual(h - HINT_BAR_HEIGHT);
      }
    },
  );

  it("leaves a side grip when the previous editor is raised again", () => {
    const survivor = { x: 224, y: 174 };
    const next = openingPlacement([survivor], view(1280, 800), 204);
    expect(next).toEqual({ x: 248, y: 208 });
  });

  it("steps past a moved window without covering its title bar", () => {
    const moved = { x: 224, y: 248 };
    const next = openingPlacement([moved], view(1280, 800), 410);
    expect(next).toEqual({ x: 248, y: 248 });
    expect(moved).toEqual({ x: 224, y: 248 });
  });

  it.each([{ x: 224, y: 148 }, { x: 223, y: 147 }])(
    "skips a new position that would hide the survivor at ($x, $y)",
    (survivor) => {
      expect(openingPlacement([survivor], view(1280, 800))).toEqual({ x: 248, y: 172 });
    },
  );

  it("prefers an earlier opening that keeps the existing grab strips reachable", () => {
    const stack = [{ x: 0, y: 0 }, { x: 5, y: 6 }];

    expect(openingPlacement(stack, view(900, 560))).toEqual({ x: 20, y: 8 });
  });

  it("uses a free opening slot when no candidate can preserve all grab strips", () => {
    const stack = [{ x: 10, y: 8 }, { x: 20, y: 8 }];

    expect(stack).not.toContainEqual(openingPlacement(stack, view(900, 560)));
  });

  it("preserves a reachable origin while reflowing windows that clamp to the same corner", () => {
    const compact = view(900, 560);
    const survivor = { x: 2, y: 0 };
    const placed = resizePlacements([survivor, { x: 224, y: 148 }, { x: 248, y: 172 }], compact);
    expect(placed[0]).toEqual(survivor);
    expect(placed[1]).toEqual({ x: 20, y: 8 });
    expect(placed[2]).not.toEqual(placed[1]);
    expect(resizePlacements(placed, view(1280, 800))).toEqual(placed);
    expect(resizePlacements(placed, compact)).toEqual(placed);
  });

  it("reserves the fitting topmost position before moving a clamped editor", () => {
    const stack = [{ x: 200, y: 124 }, { x: 384, y: 96 }, { x: 33, y: 12 }];
    const placed = resizePlacements(stack, view(1180, 720));

    expect([placed[0], placed[2]]).toEqual([stack[0], stack[2]]);
  });

  it("restores a fitting position after falling back without covering the other grab strips", () => {
    const stack = [{ x: 47, y: 40 }, { x: 134, y: 98 }, { x: 72, y: 94 }, { x: 182, y: 146 }];
    const placed = resizePlacements(stack, view(960, 600));

    expect(placed).toEqual([{ x: 47, y: 40 }, { x: 64, y: 40 }, { x: 80, y: 44 }, { x: 80, y: 48 }]);
  });

  it("keeps all still-reachable positions when there is no resize collision", () => {
    const stack = [{ x: 10, y: 4 }, { x: 20, y: 8 }, { x: 0, y: 8 }, { x: 10, y: 8 }];
    expect(resizePlacements(stack, view(900, 560))).toEqual(stack);
  });

  it("keeps contained fallback positions when the available slots are exhausted", () => {
    const compact = view(900, 560);
    const stack = Array.from({ length: 10 }, () => ({ x: 224, y: 148 }));
    const arranged = resizePlacements(stack, compact);
    expect(arranged).toHaveLength(stack.length);
    expect(new Set(arranged.map(({ x, y }) => `${x},${y}`)).size).toBeGreaterThan(1);
    for (const place of [...arranged, openingPlacement(arranged, compact)]) {
      expect(place).toEqual(containPlacement(place, compact.w, compact.h, compact.scale, compact.reserveBottom));
    }
  });

  it("anchors the stack when the minimum physical size cannot fit", () => {
    const tiny = view(100, 80);
    expect(openingPlacement([{ x: 0, y: 0 }], tiny)).toEqual({ x: 0, y: 0 });
    expect(resizePlacements([{ x: 10, y: 4 }, { x: 20, y: 8 }], tiny))
      .toEqual([{ x: 0, y: 0 }, { x: 0, y: 0 }]);
  });
});
