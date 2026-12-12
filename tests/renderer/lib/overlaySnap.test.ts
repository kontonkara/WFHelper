import { describe, expect, it } from "vitest";

import { snapOverlayPlacement } from "../../../src/lib/overlaySnap";

const AREA = { width: 1920, height: 1080 };

describe("snapOverlayPlacement", () => {
  it("snaps to the active grid step when no center or sibling guide is within threshold", () => {
    const result = snapOverlayPlacement({ x: 112, y: 205, width: 300, height: 200 }, AREA, {
      gridStep: 24,
      snapEnabled: true,
    });
    expect(result.x).toBe(120);
    expect(result.y).toBe(216);
    expect(result.guides).toEqual([]);
  });

  it("snaps to screen center and emits guide lines", () => {
    const result = snapOverlayPlacement({ x: 814, y: 444, width: 300, height: 200 }, AREA, {
      gridStep: 24,
      snapEnabled: true,
    });
    expect(result.x).toBe(810);
    expect(result.y).toBe(440);
    expect(result.guides).toEqual([
      { axis: "x", pos: 960 },
      { axis: "y", pos: 540 },
    ]);
  });

  it("aligns sibling top edge and horizontal mirror symmetry for paired overlays", () => {
    const leftPanel = { x: 100, y: 80, width: 320, height: 420 };
    const result = snapOverlayPlacement({ x: 1495, y: 84, width: 320, height: 420 }, AREA, {
      gridStep: 24,
      snapEnabled: true,
      siblings: [leftPanel],
    });
    expect(result.x).toBe(1500);
    expect(result.y).toBe(80);
    expect(result.guides).toEqual([
      { axis: "x", pos: 1820 },
      { axis: "y", pos: 80 },
    ]);
  });

  it("leaves coordinates free when snapping is disabled", () => {
    const result = snapOverlayPlacement({ x: 113, y: 207, width: 300, height: 200 }, AREA, {
      gridStep: 24,
      snapEnabled: false,
    });
    expect(result).toEqual({ x: 113, y: 207, guides: [] });
  });
});
