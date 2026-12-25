/**
 * World Map Studio — City Street Layout — Label Obstacle Field & Oriented Collision Predicates
 *
 * Pure TypeScript, zero React dependencies.
 */

import type { BBox, StreetLayoutScene, Vec2 } from '../../../schema';
import { isElevatedMonumentalStreet } from './featureGeometry';
import { computeRingBBox, pointInRing, resolveStreetWallRings } from './ringMath';

export function boxesOverlapBBox(a: BBox, b: BBox): boolean {
  return !(a[2] <= b[0] || a[0] >= b[2] || a[3] <= b[1] || a[1] >= b[3]);
}

export function boxOverlapAreaBBox(a: BBox, b: BBox): number {
  const ox = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const oy = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return ox > 0 && oy > 0 ? ox * oy : 0;
}

export function inflateBox(box: BBox, pad: number): BBox {
  return [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
}

/**
 * Unified spatial-hash occupancy grid enforcing strict zero-overlap (`overlap === 0`)
 * across ALL city label tiers (`Landmarks > Districts > Arterial/Landmark Streets >
 * Secondary Streets/Alleys > Water/Quay/Dock/Vertical Links`) and HUD exclusion zones.
 */
export class CityLabelOccupancyGrid {
  private readonly cellSize: number;
  private readonly boxes: BBox[] = [];
  private readonly buckets = new Map<number, number[]>();

  constructor(cellSize = 64) {
    this.cellSize = Math.max(16, cellSize);
  }

  private bucketKey(gx: number, gy: number): number {
    return (gx + 8192) * 32768 + (gy + 8192);
  }

  public register(box: BBox, pad = 0): void {
    const stored: BBox =
      pad > 0 ? inflateBox(box, pad) : [box[0], box[1], box[2], box[3]];
    const idx = this.boxes.length;
    this.boxes.push(stored);
    const gx0 = Math.floor(stored[0] / this.cellSize);
    const gy0 = Math.floor(stored[1] / this.cellSize);
    const gx1 = Math.floor(stored[2] / this.cellSize);
    const gy1 = Math.floor(stored[3] / this.cellSize);
    for (let gy = gy0; gy <= gy1; gy += 1) {
      for (let gx = gx0; gx <= gx1; gx += 1) {
        const key = this.bucketKey(gx, gy);
        const list = this.buckets.get(key);
        if (list) list.push(idx);
        else this.buckets.set(key, [idx]);
      }
    }
  }

  public registerAll(boxes: readonly BBox[], pad = 0): void {
    for (let i = 0; i < boxes.length; i += 1) {
      this.register(boxes[i], pad);
    }
  }

  public hasOverlap(box: BBox, pad = 0): boolean {
    const q: BBox = pad > 0 ? inflateBox(box, pad) : box;
    const gx0 = Math.floor(q[0] / this.cellSize);
    const gy0 = Math.floor(q[1] / this.cellSize);
    const gx1 = Math.floor(q[2] / this.cellSize);
    const gy1 = Math.floor(q[3] / this.cellSize);
    for (let gy = gy0; gy <= gy1; gy += 1) {
      for (let gx = gx0; gx <= gx1; gx += 1) {
        const list = this.buckets.get(this.bucketKey(gx, gy));
        if (!list) continue;
        for (let k = 0; k < list.length; k += 1) {
          if (boxesOverlapBBox(q, this.boxes[list[k]])) return true;
        }
      }
    }
    return false;
  }

  public overlapArea(box: BBox, pad = 0): number {
    const q: BBox = pad > 0 ? inflateBox(box, pad) : box;
    const gx0 = Math.floor(q[0] / this.cellSize);
    const gy0 = Math.floor(q[1] / this.cellSize);
    const gx1 = Math.floor(q[2] / this.cellSize);
    const gy1 = Math.floor(q[3] / this.cellSize);
    const multiCell = gx1 > gx0 || gy1 > gy0;
    const seen = multiCell ? new Set<number>() : null;
    let total = 0;
    for (let gy = gy0; gy <= gy1; gy += 1) {
      for (let gx = gx0; gx <= gx1; gx += 1) {
        const list = this.buckets.get(this.bucketKey(gx, gy));
        if (!list) continue;
        for (let k = 0; k < list.length; k += 1) {
          const idx = list[k];
          if (seen) {
            if (seen.has(idx)) continue;
            seen.add(idx);
          }
          total += boxOverlapAreaBBox(q, this.boxes[idx]);
        }
      }
    }
    return total;
  }

  public snapshotBoxes(): BBox[] {
    return this.boxes.slice();
  }
}

export function segmentIntersectsBox(a: Vec2, b: Vec2, box: BBox): boolean {
  const minX = Math.min(a[0], b[0]);
  const maxX = Math.max(a[0], b[0]);
  const minY = Math.min(a[1], b[1]);
  const maxY = Math.max(a[1], b[1]);
  if (maxX < box[0] || minX > box[2] || maxY < box[1] || minY > box[3]) {
    return false;
  }
  // Liang-Barsky clipping test
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  let t0 = 0;
  let t1 = 1;
  const p = [-dx, dx, -dy, dy];
  const q = [a[0] - box[0], box[2] - a[0], a[1] - box[1], box[3] - a[1]];
  for (let i = 0; i < 4; i += 1) {
    if (Math.abs(p[i]) < 1e-8) {
      if (q[i] < 0) return false;
    } else {
      const r = q[i] / p[i];
      if (p[i] < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

/* -------------------------------------------------------------------------- */
/* Shared Label Obstacle Registry (walls + monumental roofs, Canvas 2D == SVG) */
/* -------------------------------------------------------------------------- */

export interface LabelWallSegment {
  a: Vec2;
  b: Vec2;
  /** Half of the drawn stroke thickness. */
  halfWidth: number;
  box: BBox;
}

export interface LabelRoofObstacle {
  id: string;
  ring: Vec2[];
  box: BBox;
}

export interface LabelWaterObstacle {
  id: string;
  ring: Vec2[];
  box: BBox;
  /** Optional inner dry island ring (for annular fortification moats). */
  innerRing?: Vec2[];
}

export interface LabelObstacleField {
  walls: LabelWallSegment[];
  roofs: LabelRoofObstacle[];
  /** Elevated monumental bridge / viaduct deck corridors (segment + halfWidth). */
  bridges: LabelWallSegment[];
  /** Water feature polygons (rivers, canals, bays, harbors, lakes). */
  waters: LabelWaterObstacle[];
}

export const EMPTY_LABEL_OBSTACLE_FIELD: LabelObstacleField = {
  walls: [],
  roofs: [],
  bridges: [],
  waters: [],
};

/**
 * Collects every brick wall stroke segment, elevated monumental bridge corridor,
 * water feature polygon, and landmark roof footprint (main hall + wings) once so
 * landmark, district, and street labels can be tested deterministically across
 * Canvas 2D and SVG export.
 */
export function buildLabelObstacleField(layout: StreetLayoutScene): LabelObstacleField {
  const walls: LabelWallSegment[] = [];
  const roofs: LabelRoofObstacle[] = [];
  const bridges: LabelWallSegment[] = [];
  const waters: LabelWaterObstacle[] = [];

  const pushSegment = (
    target: LabelWallSegment[],
    a: Vec2,
    b: Vec2,
    halfWidth: number,
  ): void => {
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-3) return;
    target.push({
      a,
      b,
      halfWidth,
      box: [
        Math.min(a[0], b[0]) - halfWidth,
        Math.min(a[1], b[1]) - halfWidth,
        Math.max(a[0], b[0]) + halfWidth,
        Math.max(a[1], b[1]) + halfWidth,
      ],
    });
  };

  const rings = resolveStreetWallRings(layout);
  for (let i = 0; i < rings.length; i += 1) {
    const ring = rings[i];
    const halfWidth = Math.max(1.2, (Number.isFinite(ring.thickness) ? ring.thickness : 6) * 0.5);
    const lines: Vec2[][] =
      ring.segments && ring.segments.length > 0
        ? ring.segments.filter((s) => s.length >= 2)
        : [[...ring.outerRing, ring.outerRing[0]]];
    for (let l = 0; l < lines.length; l += 1) {
      const pts = lines[l];
      for (let k = 0; k + 1 < pts.length; k += 1) {
        pushSegment(walls, pts[k], pts[k + 1], halfWidth);
      }
    }
    if (
      ring.hasMoat &&
      ring.moatOuterRing &&
      ring.moatOuterRing.length >= 3 &&
      ring.moatInnerRing &&
      ring.moatInnerRing.length >= 3
    ) {
      waters.push({
        id: `moat_${i}`,
        ring: ring.moatOuterRing,
        box: computeRingBBox(ring.moatOuterRing),
        innerRing: ring.moatInnerRing,
      });
    }
  }

  const streets = layout.streets ?? [];
  for (let i = 0; i < streets.length; i += 1) {
    const seg = streets[i];
    if (!isElevatedMonumentalStreet(seg) || seg.points.length < 2) continue;
    const deckW = Math.max(6.5, Number.isFinite(seg.width) ? seg.width : 8);
    // Cover deck + stone parapets + abutment pylons + drop shadow corridor
    const halfWidth = deckW * 0.5 + 3.0;
    for (let k = 0; k + 1 < seg.points.length; k += 1) {
      pushSegment(bridges, seg.points[k], seg.points[k + 1], halfWidth);
    }
  }

  const waterFeatures = layout.waterFeatures ?? [];
  for (let i = 0; i < waterFeatures.length; i += 1) {
    const wf = waterFeatures[i];
    if (wf.polygon && wf.polygon.length >= 3) {
      waters.push({ id: wf.id, ring: wf.polygon, box: computeRingBBox(wf.polygon) });
    }
  }

  const lms = layout.landmarks ?? [];
  for (let i = 0; i < lms.length; i += 1) {
    const lm = lms[i];
    if (lm.footprint.length >= 3) {
      roofs.push({ id: lm.id, ring: lm.footprint, box: computeRingBBox(lm.footprint) });
    }
    if (lm.wings) {
      for (let w = 0; w < lm.wings.length; w += 1) {
        if (lm.wings[w].length >= 3) {
          roofs.push({
            id: lm.id,
            ring: lm.wings[w],
            box: computeRingBBox(lm.wings[w]),
          });
        }
      }
    }
  }

  return { walls, roofs, bridges, waters };
}

function pointSegmentDistance(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  const t = lenSq < 1e-12 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  return Math.hypot(p[0] - (a[0] + dx * t), p[1] - (a[1] + dy * t));
}

/** Oriented label rectangle (center, half extents, rotation) used by the shared registry. */
export interface OrientedLabelBox {
  center: Vec2;
  halfW: number;
  halfH: number;
  angle: number;
}

function toLabelLocal(p: Vec2, o: OrientedLabelBox, cos: number, sin: number): Vec2 {
  const dx = p[0] - o.center[0];
  const dy = p[1] - o.center[1];
  return [dx * cos + dy * sin, -dx * sin + dy * cos];
}

function orientedBoxAabb(o: OrientedLabelBox, pad: number): BBox {
  const c = Math.abs(Math.cos(o.angle));
  const s = Math.abs(Math.sin(o.angle));
  const hx = o.halfW * c + o.halfH * s + pad;
  const hy = o.halfW * s + o.halfH * c + pad;
  return [o.center[0] - hx, o.center[1] - hy, o.center[0] + hx, o.center[1] + hy];
}

function orientedLabelHitsSegments(
  segs: readonly LabelWallSegment[],
  box: OrientedLabelBox,
  pad: number,
): boolean {
  if (segs.length === 0) return false;
  const aabb = orientedBoxAabb(box, pad);
  const cos = Math.cos(box.angle);
  const sin = Math.sin(box.angle);
  const inner: BBox = [-box.halfW, -box.halfH, box.halfW, box.halfH];
  const corners: Vec2[] = [
    [inner[0], inner[1]],
    [inner[2], inner[1]],
    [inner[2], inner[3]],
    [inner[0], inner[3]],
  ];
  const rectDist = (p: Vec2): number =>
    Math.hypot(
      Math.max(Math.abs(p[0]) - box.halfW, 0),
      Math.max(Math.abs(p[1]) - box.halfH, 0),
    );
  for (let i = 0; i < segs.length; i += 1) {
    const w = segs[i];
    if (
      w.box[2] + pad < aabb[0] ||
      w.box[0] - pad > aabb[2] ||
      w.box[3] + pad < aabb[1] ||
      w.box[1] - pad > aabb[3]
    ) {
      continue;
    }
    const la = toLabelLocal(w.a, box, cos, sin);
    const lb = toLabelLocal(w.b, box, cos, sin);
    const reach = w.halfWidth + pad;
    if (segmentIntersectsBox(la, lb, inner)) return true;
    if (rectDist(la) <= reach || rectDist(lb) <= reach) return true;
    for (let c = 0; c < 4; c += 1) {
      if (pointSegmentDistance(corners[c], la, lb) <= reach) return true;
    }
  }
  return false;
}

/** True when any drawn wall stroke (thickness + `pad`) touches the oriented label box. */
export function orientedLabelHitsWall(
  field: LabelObstacleField,
  box: OrientedLabelBox,
  pad: number,
): boolean {
  return orientedLabelHitsSegments(field.walls, box, pad);
}

/** True when any elevated monumental bridge/viaduct corridor touches the oriented label box. */
export function orientedLabelHitsBridge(
  field: LabelObstacleField,
  box: OrientedLabelBox,
  pad: number,
): boolean {
  return orientedLabelHitsSegments(field.bridges, box, pad);
}

function ringEdgesIntersectRect(
  ring: readonly Vec2[],
  box: OrientedLabelBox,
  cos: number,
  sin: number,
  rect: BBox,
): boolean {
  const n = ring.length;
  let prev = toLabelLocal(ring[n - 1], box, cos, sin);
  for (let k = 0; k < n; k += 1) {
    const cur = toLabelLocal(ring[k], box, cos, sin);
    if (segmentIntersectsBox(prev, cur, rect)) return true;
    prev = cur;
  }
  return false;
}

function orientedLabelHitsRing(
  ring: readonly Vec2[],
  ringBox: BBox,
  box: OrientedLabelBox,
  aabb: BBox,
  cos: number,
  sin: number,
  rect: BBox,
): boolean {
  if (ringBox[2] < aabb[0] || ringBox[0] > aabb[2] || ringBox[3] < aabb[1] || ringBox[1] > aabb[3]) {
    return false;
  }
  if (pointInRing(box.center, ring)) return true;
  return ringEdgesIntersectRect(ring, box, cos, sin, rect);
}

/** True when any water polygon (river, canal, bay, harbor, lake, or moat) touches the label box. */
export function orientedLabelHitsWater(
  field: LabelObstacleField,
  box: OrientedLabelBox,
  pad: number,
): boolean {
  if (field.waters.length === 0) return false;
  const aabb = orientedBoxAabb(box, pad);
  const cos = Math.cos(box.angle);
  const sin = Math.sin(box.angle);
  const rect: BBox = [
    -box.halfW - pad,
    -box.halfH - pad,
    box.halfW + pad,
    box.halfH + pad,
  ];
  for (let i = 0; i < field.waters.length; i += 1) {
    const w = field.waters[i];
    if (w.box[2] < aabb[0] || w.box[0] > aabb[2] || w.box[3] < aabb[1] || w.box[1] > aabb[3]) {
      continue;
    }
    if (w.innerRing && w.innerRing.length >= 3) {
      if (pointInRing(box.center, w.ring) && !pointInRing(box.center, w.innerRing)) {
        return true;
      }
      if (
        ringEdgesIntersectRect(w.ring, box, cos, sin, rect) ||
        ringEdgesIntersectRect(w.innerRing, box, cos, sin, rect)
      ) {
        return true;
      }
    } else if (orientedLabelHitsRing(w.ring, w.box, box, aabb, cos, sin, rect)) {
      return true;
    }
  }
  return false;
}

/** True when a straight connector segment `[a, b]` crosses any non-moat river/canal/harbor polygon. */
export function segmentCrossesWater(
  field: LabelObstacleField,
  a: Vec2,
  b: Vec2,
): boolean {
  if (field.waters.length === 0) return false;
  const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (dist < 1.5) return false;
  const segBox: BBox = [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
  ];
  const steps = Math.max(4, Math.min(24, Math.ceil(dist / 7)));
  for (let i = 0; i < field.waters.length; i += 1) {
    const w = field.waters[i];
    if (w.innerRing && w.innerRing.length >= 3) continue; // skip outer moat ring
    if (
      w.box[2] < segBox[0] ||
      w.box[0] > segBox[2] ||
      w.box[3] < segBox[1] ||
      w.box[1] > segBox[3]
    ) {
      continue;
    }
    for (let s = 1; s < steps; s += 1) {
      const t = s / steps;
      const pt: Vec2 = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      if (pointInRing(pt, w.ring)) return true;
    }
  }
  return false;
}

/** Counts landmark roof footprints (excluding `excludeId`) that the oriented label box touches. */
export function orientedLabelRoofHits(
  field: LabelObstacleField,
  box: OrientedLabelBox,
  pad: number,
  excludeId?: string,
): number {
  if (field.roofs.length === 0) return 0;
  const aabb = orientedBoxAabb(box, pad);
  const cos = Math.cos(box.angle);
  const sin = Math.sin(box.angle);
  const rect: BBox = [
    -box.halfW - pad,
    -box.halfH - pad,
    box.halfW + pad,
    box.halfH + pad,
  ];
  let hits = 0;
  for (let i = 0; i < field.roofs.length; i += 1) {
    const r = field.roofs[i];
    if (excludeId !== undefined && r.id === excludeId) continue;
    if (orientedLabelHitsRing(r.ring, r.box, box, aabb, cos, sin, rect)) hits += 1;
  }
  return hits;
}
