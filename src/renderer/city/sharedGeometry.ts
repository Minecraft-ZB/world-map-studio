/**
 * World Map Studio — City Street Layout — Local Polygon/Clip Helpers, Canvas Path Tracers & Public Option Types
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  BBox,
  RenderedCityLandmark,
  StreetBlockKind,
  StreetLayoutScene,
  Vec2,
} from '../../schema';
import { deterministicHash } from './palette';

/* -------------------------------------------------------------------------- */
/* Headless Cartographic Geometry Helpers (Canvas 2D + SVG Shared)            */
/* -------------------------------------------------------------------------- */

export function computePolygonCentroid(polygon: readonly Vec2[]): Vec2 {
  if (polygon.length === 0) return [0, 0];
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < polygon.length; i += 1) {
    sx += polygon[i][0];
    sy += polygon[i][1];
  }
  return [sx / polygon.length, sy / polygon.length];
}

export function computePolygonBounds(polygon: readonly Vec2[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < polygon.length; i += 1) {
    const [x, y] = polygon[i];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) return [0, 0, 0, 0];
  return [minX, minY, maxX, maxY];
}

export function findLongestEdgeAngle(polygon: readonly Vec2[]): number {
  let bestLenSq = -1;
  let angle = 0;
  const n = polygon.length;
  for (let i = 0; i < n; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const lenSq = dx * dx + dy * dy;
    if (lenSq > bestLenSq) {
      bestLenSq = lenSq;
      angle = Math.atan2(dy, dx);
    }
  }
  return angle;
}

export function boxesOverlap(a: BBox, b: BBox): boolean {
  return !(a[2] <= b[0] || a[0] >= b[2] || a[3] <= b[1] || a[1] >= b[3]);
}

export function boxOverlapArea(a: BBox, b: BBox): number {
  const ox = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const oy = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return ox > 0 && oy > 0 ? ox * oy : 0;
}

/**
 * Generates clipped, boundary-aligned plowed furrow line segments inside any
 * convex or concave farm polygon. Works identically in Canvas 2D and headless SVG.
 */
export function computeFarmFurrows(
  polygon: readonly Vec2[],
  spacing = 7.5,
): Array<[Vec2, Vec2]> {
  if (polygon.length < 3 || spacing <= 1) return [];

  const [cx, cy] = computePolygonCentroid(polygon);
  const angle = findLongestEdgeAngle(polygon);
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);

  // Rotate polygon into local frame where furrows run horizontally along local X
  const local: Vec2[] = new Array(polygon.length);
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < polygon.length; i += 1) {
    const dx = polygon[i][0] - cx;
    const dy = polygon[i][1] - cy;
    const lx = dx * cosA + dy * sinA;
    const ly = -dx * sinA + dy * cosA;
    local[i] = [lx, ly];
    if (ly < minY) minY = ly;
    if (ly > maxY) maxY = ly;
  }

  const inset = 2.4;
  if (maxY - minY < spacing * 0.9) return [];

  const segments: Array<[Vec2, Vec2]> = [];
  const n = local.length;
  const startY = minY + spacing * 0.65;
  const endY = maxY - spacing * 0.45;
  const maxLines = 48;
  const effStep = Math.max(spacing, (endY - startY) / maxLines);

  for (let y = startY; y <= endY; y += effStep) {
    const xs: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const a = local[i];
      const b = local[(i + 1) % n];
      const ay = a[1];
      const by = b[1];
      if ((ay <= y && by > y) || (by <= y && ay > y)) {
        const t = (y - ay) / (by - ay);
        xs.push(a[0] + t * (b[0] - a[0]));
      }
    }
    if (xs.length < 2) continue;
    xs.sort((u, v) => u - v);

    for (let k = 0; k + 1 < xs.length; k += 2) {
      const x0 = xs[k] + inset;
      const x1 = xs[k + 1] - inset;
      if (x1 - x0 < 5) continue;
      const p0: Vec2 = [cx + x0 * cosA - y * sinA, cy + x0 * sinA + y * cosA];
      const p1: Vec2 = [cx + x1 * cosA - y * sinA, cy + x1 * sinA + y * cosA];
      segments.push([p0, p1]);
    }
  }

  return segments;
}

export function normalizeClosedRing(ring: readonly Vec2[]): Vec2[] {
  if (ring.length < 3) return [];
  const out: Vec2[] = [];
  for (let i = 0; i < ring.length; i += 1) {
    const p = ring[i];
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 0.25) {
      out.push([p[0], p[1]]);
    }
  }
  if (out.length >= 2) {
    const first = out[0];
    const last = out[out.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 0.5) {
      out.pop();
    }
  }
  return out.length >= 3 ? out : [];
}

/**
 * Expands a closed terrace polygon outward by `distance` units to form a stone
 * escarpment plinth / cliff slope base without miter spikes.
 */
export function expandRingOutward(ring: readonly Vec2[], distance: number): Vec2[] {
  const clean = normalizeClosedRing(ring);
  if (clean.length < 3 || distance <= 0) return clean;
  const [cx, cy] = computePolygonCentroid(clean);
  const n = clean.length;
  const out: Vec2[] = new Array(n);

  for (let i = 0; i < n; i += 1) {
    const prev = clean[(i - 1 + n) % n];
    const cur = clean[i];
    const next = clean[(i + 1) % n];

    // Radial outward direction from centroid
    const rx = cur[0] - cx;
    const ry = cur[1] - cy;
    const rLen = Math.hypot(rx, ry) || 1;
    const rux = rx / rLen;
    const ruy = ry / rLen;

    // Outward edge normals averaged around vertex
    const e1x = cur[0] - prev[0];
    const e1y = cur[1] - prev[1];
    const e1Len = Math.hypot(e1x, e1y) || 1;
    let n1x = -e1y / e1Len;
    let n1y = e1x / e1Len;
    if (n1x * rux + n1y * ruy < 0) {
      n1x = -n1x;
      n1y = -n1y;
    }

    const e2x = next[0] - cur[0];
    const e2y = next[1] - cur[1];
    const e2Len = Math.hypot(e2x, e2y) || 1;
    let n2x = -e2y / e2Len;
    let n2y = e2x / e2Len;
    if (n2x * rux + n2y * ruy < 0) {
      n2x = -n2x;
      n2y = -n2y;
    }

    const bx = (n1x + n2x) * 0.6 + rux * 0.4;
    const by = (n1y + n2y) * 0.6 + ruy * 0.4;
    const bLen = Math.hypot(bx, by) || 1;
    out[i] = [cur[0] + (bx / bLen) * distance, cur[1] + (by / bLen) * distance];
  }
  return out;
}

interface CliffHachureTick {
  p0: Vec2;
  p1: Vec2;
  shaded: boolean;
}

/**
 * Generates radiating masonry / cliff-escarpment hachure ticks between the terrace
 * parapet rim and the outward cliff toe ring, heavier on the SE shaded flank.
 */
export function computeTerraceCliffHachures(
  innerRing: readonly Vec2[],
  outerRing: readonly Vec2[],
  spacing = 15,
): CliffHachureTick[] {
  const n = Math.min(innerRing.length, outerRing.length);
  if (n < 3) return [];
  const ticks: CliffHachureTick[] = [];
  for (let i = 0; i < n; i += 1) {
    const a0 = innerRing[i];
    const a1 = innerRing[(i + 1) % n];
    const b0 = outerRing[i];
    const b1 = outerRing[(i + 1) % n];
    const segLen = Math.hypot(a1[0] - a0[0], a1[1] - a0[1]);
    if (segLen < 2) continue;
    const steps = Math.max(1, Math.floor(segLen / spacing));
    for (let s = 0; s < steps; s += 1) {
      const t = (s + 0.5) / steps;
      const px = a0[0] + (a1[0] - a0[0]) * t;
      const py = a0[1] + (a1[1] - a0[1]) * t;
      const qx = b0[0] + (b1[0] - b0[0]) * t;
      const qy = b0[1] + (b1[1] - b0[1]) * t;
      const dx = qx - px;
      const dy = qy - py;
      // SE lighting: outward vectors pointing South/East are in deeper shadow
      const seDot = dx * 0.707 + dy * 0.707;
      const shaded = seDot > 0;
      const frac = shaded ? 0.92 : 0.62;
      ticks.push({
        p0: [px, py],
        p1: [px + dx * frac, py + dy * frac],
        shaded,
      });
    }
  }
  return ticks;
}

export function isCitadelPlinthBlock(blk: { id: string }): boolean {
  return blk.id === 'plaza-citadel-2f-plinth' || blk.id.includes('citadel-2f-plinth');
}

export function isSoftVillageYardBlock(
  blk: { id: string; kind: StreetBlockKind },
  layout: Pick<StreetLayoutScene, 'style'>,
): boolean {
  return blk.id.startsWith('v-res-') || (layout.style === 'rural_village' && blk.kind === 'residential');
}

export function scalePolygonAboutCenter(poly: readonly Vec2[], cx: number, cy: number, scale: number): Vec2[] {
  const out: Vec2[] = new Array(poly.length);
  for (let i = 0; i < poly.length; i += 1) {
    out[i] = [cx + (poly[i][0] - cx) * scale, cy + (poly[i][1] - cy) * scale];
  }
  return out;
}

export function computeCitadelPlinthGeometry(
  polygon: readonly Vec2[],
  unitScale: number,
): {
  centroid: Vec2;
  minSpan: number;
  innerStep: Vec2[];
  capRing: Vec2[];
  batterTicks: Array<[Vec2, Vec2]>;
  ashlarCourses: Array<[Vec2, Vec2]>;
} {
  const centroid = computePolygonCentroid(polygon);
  const [minX, minY, maxX, maxY] = computePolygonBounds(polygon);
  const minSpan = Math.min(maxX - minX, maxY - minY);
  const innerStep = scalePolygonAboutCenter(polygon, centroid[0], centroid[1], 0.87);
  const capRing = scalePolygonAboutCenter(polygon, centroid[0], centroid[1], 0.79);

  // Masonry batter / retaining slope hachures along the outer plinth escarpment
  const batterTicks: Array<[Vec2, Vec2]> = [];
  const tickStep = Math.max(5.5, 9 * unitScale);
  const n = polygon.length;
  for (let i = 0; i < n; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    const ia = innerStep[i];
    const ib = innerStep[(i + 1) % n];
    const edgeLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(1, Math.floor(edgeLen / tickStep));
    for (let s = 1; s <= steps; s += 1) {
      const t = s / (steps + 1);
      const ox = a[0] + (b[0] - a[0]) * t;
      const oy = a[1] + (b[1] - a[1]) * t;
      const ix = ia[0] + (ib[0] - ia[0]) * t;
      const iy = ia[1] + (ib[1] - ia[1]) * t;
      batterTicks.push([
        [ox, oy],
        [ox + (ix - ox) * 0.78, oy + (iy - oy) * 0.78],
      ]);
    }
  }

  const ashlarCourses = computeFarmFurrows(innerStep, Math.max(8, 11 * unitScale));
  return { centroid, minSpan, innerStep, capRing, batterTicks, ashlarCourses };
}

export function isPolyNearClip(poly: readonly Vec2[], clip: BBox, pad: number): boolean {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < poly.length; i += 1) {
    const x = poly[i][0];
    const y = poly[i][1];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return !(
    maxX < clip[0] - pad ||
    minX > clip[2] + pad ||
    maxY < clip[1] - pad ||
    minY > clip[3] + pad
  );
}

export function isPointNearClip(pt: Vec2, clip: BBox, pad: number): boolean {
  return (
    pt[0] >= clip[0] - pad &&
    pt[0] <= clip[2] + pad &&
    pt[1] >= clip[1] - pad &&
    pt[1] <= clip[3] + pad
  );
}

export function computeParkTreeDots(polygon: readonly Vec2[], blockId: string): Vec2[] {
  if (polygon.length < 3) return [];
  const [cx, cy] = computePolygonCentroid(polygon);
  let maxDist = 0;
  for (let i = 0; i < polygon.length; i += 1) {
    const d = Math.hypot(polygon[i][0] - cx, polygon[i][1] - cy);
    if (d > maxDist) maxDist = d;
  }
  const r = Math.max(8, maxDist * 0.42);
  const hash = deterministicHash(blockId);
  const count = Math.max(3, Math.min(7, Math.floor(maxDist / 16)));
  const dots: Vec2[] = [];
  for (let i = 0; i < count; i += 1) {
    const a = ((hash % 360) * Math.PI) / 180 + (i * Math.PI * 2) / count;
    const dist = r * (0.42 + ((hash >> (i * 3)) & 7) / 14);
    dots.push([cx + Math.cos(a) * dist, cy + Math.sin(a) * dist]);
  }
  return dots;
}

export function resolveLandmarkCenter(lm: RenderedCityLandmark): Vec2 {
  if (
    Array.isArray(lm.position) &&
    Number.isFinite(lm.position[0]) &&
    Number.isFinite(lm.position[1])
  ) {
    return [lm.position[0], lm.position[1]];
  }
  return computePolygonCentroid(lm.footprint);
}

/**
 * Normalizes an angle in radians to the upright reading range `(-PI/2, +PI/2]`
 * (`(-90°, +90°]`) so street text is never rendered upside-down.
 */
export function normalizeUprightAngleRad(rad: number): number {
  let a = rad;
  while (a > Math.PI * 0.5) a -= Math.PI;
  while (a <= -Math.PI * 0.5) a += Math.PI;
  return a;
}

/* -------------------------------------------------------------------------- */
/* Canvas 2D Street Layout Painter                                            */
/* -------------------------------------------------------------------------- */

export function tracePoly(ctx: CanvasRenderingContext2D, ring: readonly Vec2[]): void {
  if (ring.length < 3) return;
  ctx.moveTo(ring[0][0], ring[0][1]);
  for (let i = 1; i < ring.length; i += 1) {
    ctx.lineTo(ring[i][0], ring[i][1]);
  }
  ctx.closePath();
}

export function tracePolyOffset(
  ctx: CanvasRenderingContext2D,
  ring: readonly Vec2[],
  ox: number,
  oy: number,
): void {
  if (ring.length < 3) return;
  ctx.moveTo(ring[0][0] + ox, ring[0][1] + oy);
  for (let i = 1; i < ring.length; i += 1) {
    ctx.lineTo(ring[i][0] + ox, ring[i][1] + oy);
  }
  ctx.closePath();
}

export function traceLine(ctx: CanvasRenderingContext2D, pts: readonly Vec2[]): void {
  if (pts.length < 2) return;
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i += 1) {
    ctx.lineTo(pts[i][0], pts[i][1]);
  }
}

/* -------------------------------------------------------------------------- */
/* Upright Curved Street Name Placement (Shared Canvas 2D + Headless SVG)     */
/* -------------------------------------------------------------------------- */

export interface StreetLabelPlacement {
  streetId: string;
  name: string;
  isLandmarkStreet: boolean;
  position: Vec2;
  /** Upright reading angle in radians, strictly within `(-PI/2, +PI/2]`. */
  angleRad: number;
  /** Upright reading angle in degrees, strictly within `(-90, +90]`. */
  angleDeg: number;
  fontSize: number;
  box: BBox;
}

export interface RenderStreetLayoutOptions {
  sceneWidth: number;
  sceneHeight: number;
  scaleComp?: number;
  /** Current viewport zoom scale (`0.25`..`24`), used for smart building LOD & crisp vector strokes. */
  viewportScale?: number;
  /** Optional label-sizing viewport scale override (defaults to `viewportScale`; preserves poster-legible labels on 2x/4x full-map PNG exports). */
  labelViewportScale?: number;
  paperTile?: HTMLCanvasElement | null;
  background?: 'theme' | 'transparent' | string;
  showGrid?: boolean;
  clipBounds?: BBox;
  /** Optional map of `settlementEntityId -> displayName` for live renames. */
  landmarkNameOverrides?: ReadonlyMap<string, string>;
}

/* -------------------------------------------------------------------------- */
/* Multi-Tier City Onion-Skin Wireframe / Ghost Perspective Renderer          */
/* -------------------------------------------------------------------------- */

export interface RenderStreetLayoutOnionSkinOptions {
  /** Translucent overlay opacity in `[0, 0.6]` (default `0.3`). */
  opacity?: number;
  scaleComp?: number;
  isDarkSubstrate?: boolean;
}

export interface BuildStreetLayoutSvgOptions {
  landmarkNameOverrides?: ReadonlyMap<string, string>;
  sceneWidth?: number;
  sceneHeight?: number;
  /** Optional zoom level (`1.0` default macro overview; `>= 1.25` LOD 2; `>= 3.20` LOD 3). */
  lodZoom?: number;
}
