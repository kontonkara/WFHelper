export interface PlacementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SnapGuide {
  axis: "x" | "y";
  pos: number;
}

export interface SnapPlacementOptions {
  gridStep: number;
  snapEnabled: boolean;
  siblings?: readonly PlacementRect[];
  threshold?: number;
}

export interface SnapPlacementResult {
  x: number;
  y: number;
  guides: SnapGuide[];
}

const DEFAULT_SNAP_THRESHOLD = 10;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(min, value), max);
}

/** Snap a dragged overlay rect to screen center, sibling edges/mirror, or grid lines. */
export function snapOverlayPlacement(
  rect: PlacementRect,
  area: { width: number; height: number },
  options: SnapPlacementOptions,
): SnapPlacementResult {
  const maxX = Math.max(0, area.width - rect.width);
  const maxY = Math.max(0, area.height - rect.height);
  let x = clamp(rect.x, 0, maxX);
  let y = clamp(rect.y, 0, maxY);

  if (!options.snapEnabled) {
    return { x, y, guides: [] };
  }

  const threshold = options.threshold ?? DEFAULT_SNAP_THRESHOLD;
  const guides: SnapGuide[] = [];
  const xTargets: Array<{ targetX: number; guidePos: number }> = [
    { targetX: (area.width - rect.width) / 2, guidePos: area.width / 2 },
  ];
  const yTargets: Array<{ targetY: number; guidePos: number }> = [
    { targetY: (area.height - rect.height) / 2, guidePos: area.height / 2 },
  ];

  for (const sib of options.siblings ?? []) {
    xTargets.push(
      { targetX: sib.x, guidePos: sib.x },
      { targetX: sib.x + sib.width - rect.width, guidePos: sib.x + sib.width },
      { targetX: sib.x + (sib.width - rect.width) / 2, guidePos: sib.x + sib.width / 2 },
      // Mirror symmetry across horizontal screen center (e.g. left/right riven panels).
      { targetX: area.width - sib.x - rect.width, guidePos: area.width - sib.x },
    );
    yTargets.push(
      { targetY: sib.y, guidePos: sib.y },
      { targetY: sib.y + sib.height - rect.height, guidePos: sib.y + sib.height },
      { targetY: sib.y + (sib.height - rect.height) / 2, guidePos: sib.y + sib.height / 2 },
    );
  }

  let snappedX = false;
  let bestDx = threshold + 1;
  let bestX = x;
  let bestGuideX: number | null = null;
  for (const candidate of xTargets) {
    const clampedTarget = clamp(candidate.targetX, 0, maxX);
    const dist = Math.abs(x - clampedTarget);
    if (dist <= threshold && dist < bestDx) {
      bestDx = dist;
      bestX = clampedTarget;
      bestGuideX = candidate.guidePos;
      snappedX = true;
    }
  }
  if (snappedX && bestGuideX !== null) {
    x = bestX;
    guides.push({ axis: "x", pos: bestGuideX });
  } else if (options.gridStep > 0) {
    x = clamp(Math.round(x / options.gridStep) * options.gridStep, 0, maxX);
  }

  let snappedY = false;
  let bestDy = threshold + 1;
  let bestY = y;
  let bestGuideY: number | null = null;
  for (const candidate of yTargets) {
    const clampedTarget = clamp(candidate.targetY, 0, maxY);
    const dist = Math.abs(y - clampedTarget);
    if (dist <= threshold && dist < bestDy) {
      bestDy = dist;
      bestY = clampedTarget;
      bestGuideY = candidate.guidePos;
      snappedY = true;
    }
  }
  if (snappedY && bestGuideY !== null) {
    y = bestY;
    guides.push({ axis: "y", pos: bestGuideY });
  } else if (options.gridStep > 0) {
    y = clamp(Math.round(y / options.gridStep) * options.gridStep, 0, maxY);
  }

  return { x, y, guides };
}
