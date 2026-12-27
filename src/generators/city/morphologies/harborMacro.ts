/**
 * World Map Studio — `crescent_harbor` Macro Morphology Hook
 * (`src/generators/city/morphologies/harborMacro.ts`)
 *
 * Preserves 100% of Wave 6 harbor geometry contracts (zero street additions/
 * deletions, zero `st.points`/`st.width` edits, zero `waterFeatures` edits):
 *   1. Dry-bank promenade avenue tagging (`treeAllee: true`):
 *      Uses 1.0u polyline sampling (`pts.length <= 1` only skip), exact
 *      Liang–Barsky bridge deck OBB intersection, water/pier containment and
 *      edge-crossing checks, and dual-side normal offset clearance
 *      `alleeOffset = st.width * 0.5 + max(1.4, 2.3 * clamp(1.4 / max(0.01, mpu), 0.35, 1.15))`
 *      to annotate the dry `st-art-in-open-ring` distributor ring and 3–6 main
 *      landward radial arterials, while stripping any violating `treeAllee`.
 *   2. Twin-flank coastal wetland & windbreak groves (`harbor-wetland-*`):
 *      Uses an isolated RNG fork (`ctx.rng.fork('harbor-macro')`) and data-level
 *      idempotency guard to plant up to 40 `kind: 'grove'` trees strictly on
 *      dry land along both outer coastal flanks framing the bay, clearing all
 *      water, piers, bridges, roads, non-farm blocks/suburbZones, buildings,
 *      walls/moats, landmarks (including `wings`), and existing trees.
 */

import type {
  StreetBridgeSpec,
  StreetSegment,
  StreetTreeDot,
  StreetWallRing,
  StreetWaterFeature,
} from '../../../schema/engine-contract';
import type { Vec2 } from '../../../schema/types';
import { clamp, dist } from '../../../engine/geometry';
import {
  bboxOfPts,
  minDistToOpenRing,
  pointInOpenPolyXY,
  pointToSegDistSq,
  r2,
  roundPt,
  signedArea,
  stripClosingDuplicate,
} from '../../buildingSynthesizer';
import type { MorphologyHookContext } from './types';

const MAX_LANDWARD_ALLEES = 6;
const MIN_LANDWARD_ALLEES = 3;
const MIN_ALLEE_STREET_LEN = 12;
const ALLEE_SAMPLE_STEP = 1.0;
const MAX_ALLEE_SAMPLES = 4000;
const BRIDGE_END_PAD = 0.35;
const BRIDGE_EXTRA_WIDTH = 0.35;
const WETLAND_BRIDGE_END_PAD = 2.0;

const MAX_WETLAND_TREES = 40;
const WETLAND_CLUSTER_PREFIX = 'harbor-wetland-';

interface PolyObstacle {
  readonly open: Vec2[];
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

interface WaterObstacle extends PolyObstacle {
  readonly feature: StreetWaterFeature;
  readonly piers: PolyObstacle[];
  readonly bridges: readonly StreetBridgeSpec[];
}

interface WallCache extends PolyObstacle {
  readonly wall: StreetWallRing;
  readonly area: number;
  readonly moat: PolyObstacle | null;
}

interface SegObstacle {
  readonly ax: number;
  readonly ay: number;
  readonly bx: number;
  readonly by: number;
  readonly halfW: number;
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

interface PlacedTree {
  readonly x: number;
  readonly y: number;
  readonly r: number;
}

function makePolyObstacle(raw: readonly Vec2[] | undefined): PolyObstacle | null {
  if (!raw || raw.length < 3) return null;
  const open = stripClosingDuplicate(raw);
  if (open.length < 3) return null;
  const bb = bboxOfPts(open);
  return {
    open,
    minX: bb.minX,
    minY: bb.minY,
    maxX: bb.maxX,
    maxY: bb.maxY,
  };
}

function inBBox(px: number, py: number, poly: PolyObstacle, pad: number): boolean {
  return (
    px >= poly.minX - pad &&
    px <= poly.maxX + pad &&
    py >= poly.minY - pad &&
    py <= poly.maxY + pad
  );
}

function insidePolyWithMargin(px: number, py: number, poly: PolyObstacle, margin: number): boolean {
  if (!inBBox(px, py, poly, margin)) return false;
  if (pointInOpenPolyXY(px, py, poly.open)) return true;
  if (margin <= 0) return false;
  return minDistToOpenRing(px, py, poly.open) < margin;
}

function polylineLength(pts: readonly Vec2[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += dist(pts[i - 1], pts[i]);
  }
  return total;
}

function computeAlleeOffsets(st: StreetSegment, metersPerUnit: number): readonly [number, number] {
  const mpu = Math.max(0.01, metersPerUnit || 1);
  const rScale = clamp(1.4 / mpu, 0.35, 1.15);
  const unitScale = clamp(2.0 / mpu, 0.34, 1.35);
  return [
    st.width * 0.5 + Math.max(1.4, 2.3 * rScale),
    st.width * 0.5 + Math.max(1.4, 2.3 * unitScale),
  ];
}

function buildDockObstacles(blocks: MorphologyHookContext['blocks']): PolyObstacle[] {
  const out: PolyObstacle[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (blk.kind !== 'dock') continue;
    const po = makePolyObstacle(blk.polygon);
    if (po) out.push(po);
  }
  return out;
}

function buildWaterObstacles(features: readonly StreetWaterFeature[]): WaterObstacle[] {
  const out: WaterObstacle[] = [];
  for (let i = 0; i < features.length; i += 1) {
    const wf = features[i];
    const poly = makePolyObstacle(wf.polygon);
    if (!poly) continue;
    const piers: PolyObstacle[] = [];
    const rawPiers = wf.piers ?? [];
    for (let pi = 0; pi < rawPiers.length; pi += 1) {
      const po = makePolyObstacle(rawPiers[pi]);
      if (po) piers.push(po);
    }
    out.push({
      ...poly,
      feature: wf,
      piers,
      bridges: wf.bridges ?? [],
    });
  }
  return out;
}

function buildWallCaches(walls: readonly StreetWallRing[]): WallCache[] {
  const out: WallCache[] = [];
  for (let i = 0; i < walls.length; i += 1) {
    const wall = walls[i];
    const poly = makePolyObstacle(wall.outerRing);
    if (!poly) continue;
    const moat = wall.hasMoat ? makePolyObstacle(wall.moatOuterRing) : null;
    out.push({
      ...poly,
      wall,
      area: Math.abs(signedArea(poly.open)),
      moat,
    });
  }
  out.sort((a, b) => b.area - a.area);
  return out;
}

function resolveBridgeHalfExtents(
  br: StreetBridgeSpec,
  endPad: number,
  extraWidth: number,
): { halfLen: number; halfW: number } {
  const rawHalfLen = Math.max(
    (br.length ?? Math.max(24, br.width * 4)) * 0.5,
    (br.length ?? Math.max(br.width * 2.2, 18)) * 0.5,
  );
  return {
    halfLen: rawHalfLen + endPad,
    halfW: br.width * 0.5 + extraWidth,
  };
}

function isPointInBridgeDeck(
  px: number,
  py: number,
  br: StreetBridgeSpec,
  endPad: number,
  extraWidth: number,
): boolean {
  const { halfLen, halfW } = resolveBridgeHalfExtents(br, endPad, extraWidth);
  const dx = px - br.position[0];
  const dy = py - br.position[1];
  const cs = Math.cos(br.angle);
  const sn = Math.sin(br.angle);
  const along = dx * cs + dy * sn;
  const across = -dx * sn + dy * cs;
  return Math.abs(along) <= halfLen && Math.abs(across) <= halfW;
}

/** Exact Liang–Barsky 2D segment vs oriented bridge deck OBB intersection. */
function segIntersectsBridgeDeck(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  br: StreetBridgeSpec,
  endPad: number,
  extraWidth: number,
): boolean {
  const { halfLen, halfW } = resolveBridgeHalfExtents(br, endPad, extraWidth);
  const cs = Math.cos(br.angle);
  const sn = Math.sin(br.angle);
  const ox = br.position[0];
  const oy = br.position[1];
  const x0 = (ax - ox) * cs + (ay - oy) * sn;
  const y0 = -(ax - ox) * sn + (ay - oy) * cs;
  const x1 = (bx - ox) * cs + (by - oy) * sn;
  const y1 = -(bx - ox) * sn + (by - oy) * cs;
  const dx = x1 - x0;
  const dy = y1 - y0;

  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-12) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  if (
    !clip(-dx, x0 + halfLen) ||
    !clip(dx, halfLen - x0) ||
    !clip(-dy, y0 + halfW) ||
    !clip(dy, halfW - y0)
  ) {
    return false;
  }
  return t1 >= t0 && t1 > 1e-4 && t0 < 1 - 1e-4;
}

function polylineIntersectsAnyBridge(
  pts: readonly Vec2[],
  waters: readonly WaterObstacle[],
  endPad: number,
  extraWidth: number,
): boolean {
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    for (let wi = 0; wi < waters.length; wi += 1) {
      const bridges = waters[wi].bridges;
      for (let bi = 0; bi < bridges.length; bi += 1) {
        if (segIntersectsBridgeDeck(a[0], a[1], b[0], b[1], bridges[bi], endPad, extraWidth)) {
          return true;
        }
      }
    }
  }
  return false;
}

function isPointInsideAnyBridge(
  px: number,
  py: number,
  waters: readonly WaterObstacle[],
  endPad: number,
  extraWidth: number,
): boolean {
  for (let i = 0; i < waters.length; i += 1) {
    const bridges = waters[i].bridges;
    for (let bi = 0; bi < bridges.length; bi += 1) {
      if (isPointInBridgeDeck(px, py, bridges[bi], endPad, extraWidth)) {
        return true;
      }
    }
  }
  return false;
}

function isPointInsideAnyWaterPierOrDock(
  px: number,
  py: number,
  waters: readonly WaterObstacle[],
  dockPolys: readonly PolyObstacle[],
): boolean {
  for (let i = 0; i < waters.length; i += 1) {
    const wf = waters[i];
    if (inBBox(px, py, wf, 0) && pointInOpenPolyXY(px, py, wf.open)) {
      return true;
    }
    const piers = wf.piers;
    for (let pi = 0; pi < piers.length; pi += 1) {
      const pier = piers[pi];
      if (inBBox(px, py, pier, 0) && pointInOpenPolyXY(px, py, pier.open)) {
        return true;
      }
    }
  }
  for (let di = 0; di < dockPolys.length; di += 1) {
    const dock = dockPolys[di];
    if (inBBox(px, py, dock, 0) && pointInOpenPolyXY(px, py, dock.open)) {
      return true;
    }
  }
  return false;
}

function segProperCrosses(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const rx = bx - ax;
  const ry = by - ay;
  const sx = dx - cx;
  const sy = dy - cy;
  const den = rx * sy - ry * sx;
  if (den > -1e-10 && den < 1e-10) return false;
  const qx = cx - ax;
  const qy = cy - ay;
  const t = (qx * sy - qy * sx) / den;
  if (t <= 1e-4 || t >= 1 - 1e-4) return false;
  const u = (qx * ry - qy * rx) / den;
  return u > 1e-4 && u < 1 - 1e-4;
}

function segCrossesPolyEdge(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  sMinX: number,
  sMaxX: number,
  sMinY: number,
  sMaxY: number,
  poly: PolyObstacle,
): boolean {
  if (sMaxX < poly.minX || sMinX > poly.maxX || sMaxY < poly.minY || sMinY > poly.maxY) {
    return false;
  }
  const open = poly.open;
  const n = open.length;
  for (let e = 0; e < n; e += 1) {
    const c = open[e];
    const d = open[e + 1 < n ? e + 1 : 0];
    const cx = c[0];
    const dx = d[0];
    if ((cx > dx ? cx : dx) < sMinX || (cx < dx ? cx : dx) > sMaxX) continue;
    const cy = c[1];
    const dy = d[1];
    if ((cy > dy ? cy : dy) < sMinY || (cy < dy ? cy : dy) > sMaxY) continue;
    if (segProperCrosses(ax, ay, bx, by, cx, cy, dx, dy)) {
      return true;
    }
  }
  return false;
}

function polylineCrossesAnyWaterPierOrDockEdge(
  pts: readonly Vec2[],
  waters: readonly WaterObstacle[],
  dockPolys: readonly PolyObstacle[],
): boolean {
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const ax = a[0];
    const ay = a[1];
    const bx = b[0];
    const by = b[1];
    const sMinX = ax < bx ? ax : bx;
    const sMaxX = ax > bx ? ax : bx;
    const sMinY = ay < by ? ay : by;
    const sMaxY = ay > by ? ay : by;

    for (let wi = 0; wi < waters.length; wi += 1) {
      const wf = waters[wi];
      if (segCrossesPolyEdge(ax, ay, bx, by, sMinX, sMaxX, sMinY, sMaxY, wf)) {
        return true;
      }
      const piers = wf.piers;
      for (let pi = 0; pi < piers.length; pi += 1) {
        if (segCrossesPolyEdge(ax, ay, bx, by, sMinX, sMaxX, sMinY, sMaxY, piers[pi])) {
          return true;
        }
      }
    }
    for (let di = 0; di < dockPolys.length; di += 1) {
      if (segCrossesPolyEdge(ax, ay, bx, by, sMinX, sMaxX, sMinY, sMaxY, dockPolys[di])) {
        return true;
      }
    }
  }
  return false;
}

function isPointAndOffsetsDry(
  sx: number,
  sy: number,
  nx: number,
  ny: number,
  waters: readonly WaterObstacle[],
  dockPolys: readonly PolyObstacle[],
  alleeOffsets: readonly [number, number],
): boolean {
  if (isPointInsideAnyWaterPierOrDock(sx, sy, waters, dockPolys)) return false;
  if (isPointInsideAnyBridge(sx, sy, waters, BRIDGE_END_PAD, BRIDGE_EXTRA_WIDTH)) return false;
  const maxOffset = Math.max(alleeOffsets[0], alleeOffsets[1]);
  const offsetsToCheck =
    Math.abs(alleeOffsets[0] - alleeOffsets[1]) > 1e-6 ? alleeOffsets : [maxOffset];
  for (let oi = 0; oi < offsetsToCheck.length; oi += 1) {
    const off = offsetsToCheck[oi];
    if (off <= 0) continue;
    const lx = sx + nx * off;
    const ly = sy + ny * off;
    const rx = sx - nx * off;
    const ry = sy - ny * off;
    if (
      isPointInsideAnyWaterPierOrDock(lx, ly, waters, dockPolys) ||
      isPointInsideAnyWaterPierOrDock(rx, ry, waters, dockPolys)
    ) {
      return false;
    }
    if (
      isPointInsideAnyBridge(lx, ly, waters, BRIDGE_END_PAD, BRIDGE_EXTRA_WIDTH) ||
      isPointInsideAnyBridge(rx, ry, waters, BRIDGE_END_PAD, BRIDGE_EXTRA_WIDTH)
    ) {
      return false;
    }
  }
  return true;
}

function isDryAlleeCorridor(
  st: StreetSegment,
  waters: readonly WaterObstacle[],
  dockPolys: readonly PolyObstacle[],
  alleeOffsets: readonly [number, number],
): boolean {
  if (waters.length === 0 && dockPolys.length === 0) return true;
  const pts = st.points;
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLen = Math.hypot(dx, dy);
    const nx = segLen > 1e-9 ? -dy / segLen : 0;
    const ny = segLen > 1e-9 ? dx / segLen : 1;
    const steps = Math.min(MAX_ALLEE_SAMPLES, Math.max(2, Math.ceil(segLen / ALLEE_SAMPLE_STEP)));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const sx = a[0] + dx * t;
      const sy = a[1] + dy * t;
      if (!isPointAndOffsetsDry(sx, sy, nx, ny, waters, dockPolys, alleeOffsets)) {
        return false;
      }
    }
  }

  if (polylineIntersectsAnyBridge(pts, waters, BRIDGE_END_PAD, BRIDGE_EXTRA_WIDTH)) {
    return false;
  }
  if (polylineCrossesAnyWaterPierOrDockEdge(pts, waters, dockPolys)) {
    return false;
  }
  return true;
}

function isHardExcludedStreet(st: StreetSegment): boolean {
  if (st.elevated === true) return true;
  if (st.style === 'monumental_bridge' || st.style === 'viaduct') return true;
  if (
    st.kind === 'alley' ||
    st.kind === 'passage' ||
    st.kind === 'rail' ||
    st.kind === 'dirt_path'
  ) {
    return true;
  }
  const id = st.id;
  return (
    id.startsWith('st-bridge-') ||
    id.startsWith('st-ext-') ||
    id.startsWith('st-rail-') ||
    id.startsWith('st-runway-') ||
    id.startsWith('st-taxi') ||
    id.startsWith('st-sub-')
  );
}

function isOpenDistributorRing(st: StreetSegment): boolean {
  return st.id === 'st-art-in-open-ring' || st.id.startsWith('st-art-in-open-ring-');
}

function tagDryHarborPromenades(
  ctx: MorphologyHookContext,
  waters: readonly WaterObstacle[],
  dockPolys: readonly PolyObstacle[],
): void {
  const candidates: Array<{
    st: StreetSegment;
    priority: number;
    len: number;
  }> = [];
  const fallbackStreets: Array<{
    st: StreetSegment;
    len: number;
  }> = [];

  for (let i = 0; i < ctx.streets.length; i += 1) {
    const st = ctx.streets[i];
    if (st.treeAllee) delete st.treeAllee;
    const pts = st.points;
    if (!pts || pts.length <= 1) continue;

    if (isHardExcludedStreet(st)) continue;

    const alleeOffsets = computeAlleeOffsets(st, ctx.metersPerUnit);
    if (!isDryAlleeCorridor(st, waters, dockPolys, alleeOffsets)) continue;

    if (isOpenDistributorRing(st)) {
      st.treeAllee = true;
      continue;
    }

    if (st.id === 'st-harbor-quay') continue;

    const len = polylineLength(pts);
    if (len < MIN_ALLEE_STREET_LEN) continue;

    if (st.kind === 'arterial') {
      let priority = 10;
      if (st.id.startsWith('st-art-in-open-')) priority = 40;
      else if (st.id === 'st-harbor-terrace-spine' || st.id.startsWith('st-harbor-terrace-')) {
        priority = 35;
      } else if (st.id.startsWith('st-art-in-')) priority = 32;
      else if (st.id.startsWith('st-art-')) priority = 24;
      candidates.push({ st, priority, len });
    } else if (st.kind === 'street' && st.width >= 2.8 && len >= 18) {
      fallbackStreets.push({ st, len });
    }
  }

  candidates.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    const dw = b.st.width - a.st.width;
    if (Math.abs(dw) > 1e-6) return dw;
    const dl = b.len - a.len;
    if (Math.abs(dl) > 1e-6) return dl;
    return a.st.id.localeCompare(b.st.id);
  });

  const pickedCount = Math.min(MAX_LANDWARD_ALLEES, candidates.length);
  for (let i = 0; i < pickedCount; i += 1) {
    candidates[i].st.treeAllee = true;
  }

  if (pickedCount < MIN_LANDWARD_ALLEES && fallbackStreets.length > 0) {
    fallbackStreets.sort((a, b) => {
      const dw = b.st.width - a.st.width;
      if (Math.abs(dw) > 1e-6) return dw;
      const dl = b.len - a.len;
      if (Math.abs(dl) > 1e-6) return dl;
      return a.st.id.localeCompare(b.st.id);
    });
    const extra = Math.min(MIN_LANDWARD_ALLEES - pickedCount, fallbackStreets.length);
    for (let i = 0; i < extra; i += 1) {
      fallbackStreets[i].st.treeAllee = true;
    }
  }
}

function countExistingWetlandTrees(trees: readonly StreetTreeDot[]): number {
  let count = 0;
  for (let i = 0; i < trees.length; i += 1) {
    if (trees[i].clusterId?.startsWith(WETLAND_CLUSTER_PREFIX)) {
      count += 1;
    }
  }
  return count;
}

function buildStreetSegObstacles(streets: readonly StreetSegment[]): SegObstacle[] {
  const out: SegObstacle[] = [];
  for (let i = 0; i < streets.length; i += 1) {
    const st = streets[i];
    const pts = st.points;
    if (!pts || pts.length <= 1) continue;
    const halfW = Math.max(0.8, st.width * 0.5);
    for (let k = 1; k < pts.length; k += 1) {
      const a = pts[k - 1];
      const b = pts[k];
      const ax = a[0];
      const ay = a[1];
      const bx = b[0];
      const by = b[1];
      out.push({
        ax,
        ay,
        bx,
        by,
        halfW,
        minX: (ax < bx ? ax : bx) - halfW,
        minY: (ay < by ? ay : by) - halfW,
        maxX: (ax > bx ? ax : bx) + halfW,
        maxY: (ay > by ? ay : by) + halfW,
      });
    }
  }
  return out;
}

interface SeaBasis {
  readonly seaX: number;
  readonly seaY: number;
  readonly tanX: number;
  readonly tanY: number;
  readonly halfSea: number;
  readonly halfTan: number;
}

function resolveHarborSeaBasis(
  bounds: MorphologyHookContext['bounds'],
  waters: readonly WaterObstacle[],
): SeaBasis {
  const [bMinX, bMinY, bMaxX, bMaxY] = bounds;
  const bCx = (bMinX + bMaxX) * 0.5;
  const bCy = (bMinY + bMaxY) * 0.5;
  const halfW = Math.max(1, (bMaxX - bMinX) * 0.5);
  const halfH = Math.max(1, (bMaxY - bMinY) * 0.5);

  const harbor =
    waters.find((w) => w.feature.id === 'wf-harbor-bay' || w.feature.kind === 'harbor') ??
    waters[0];

  let seaX = 0;
  let seaY = 1;
  if (harbor) {
    let sx = 0;
    let sy = 0;
    const open = harbor.open;
    for (let i = 0; i < open.length; i += 1) {
      sx += open[i][0];
      sy += open[i][1];
    }
    const hx = sx / open.length;
    const hy = sy / open.length;
    const dxNorm = (hx - bCx) / halfW;
    const dyNorm = (hy - bCy) / halfH;
    if (Math.abs(dxNorm) > Math.abs(dyNorm)) {
      seaX = dxNorm >= 0 ? 1 : -1;
      seaY = 0;
    } else {
      seaX = 0;
      seaY = dyNorm >= 0 ? 1 : -1;
    }
  }

  const tanX = -seaY;
  const tanY = seaX;
  const isHorizSea = seaX !== 0;
  return {
    seaX,
    seaY,
    tanX,
    tanY,
    halfSea: isHorizSea ? halfW : halfH,
    halfTan: isHorizSea ? halfH : halfW,
  };
}

function plantCoastalWetlandGroves(
  ctx: MorphologyHookContext,
  waters: readonly WaterObstacle[],
  outerWall: WallCache | null,
  rng: MorphologyHookContext['rng'],
): void {
  if (countExistingWetlandTrees(ctx.trees) > 0) return;

  const scale = clamp(Math.min(ctx.width, ctx.height) / 620, 0.72, 1.32);
  const rMin = 1.8 * scale;
  const rMax = 2.8 * scale;
  const boundsPad = Math.max(6, rMax + 3);
  const [bMinX, bMinY, bMaxX, bMaxY] = ctx.bounds;
  const minX = bMinX + boundsPad;
  const maxX = bMaxX - boundsPad;
  const minY = bMinY + boundsPad;
  const maxY = bMaxY - boundsPad;
  if (maxX <= minX || maxY <= minY) return;

  const streetObs = buildStreetSegObstacles(ctx.streets);

  const blockObs: PolyObstacle[] = [];
  const buildingObs: PolyObstacle[] = [];
  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const blk = ctx.blocks[i];
    if (blk.kind !== 'farm') {
      const po = makePolyObstacle(blk.polygon);
      if (po) blockObs.push(po);
    }
    const bldgs = blk.buildings ?? [];
    for (let bi = 0; bi < bldgs.length; bi += 1) {
      const bo = makePolyObstacle(bldgs[bi].polygon);
      if (bo) buildingObs.push(bo);
    }
  }
  const suburbZones = ctx.suburbZones ?? [];
  for (let i = 0; i < suburbZones.length; i += 1) {
    const sz = suburbZones[i];
    if (sz.kind !== 'farm') {
      const po = makePolyObstacle(sz.polygon);
      if (po) blockObs.push(po);
    }
    const bldgs = sz.buildings ?? [];
    for (let bi = 0; bi < bldgs.length; bi += 1) {
      const bo = makePolyObstacle(bldgs[bi].polygon);
      if (bo) buildingObs.push(bo);
    }
  }

  const landmarkPolys: PolyObstacle[] = [];
  const landmarkPoints: Array<{ x: number; y: number; r: number }> = [];
  for (let i = 0; i < ctx.landmarks.length; i += 1) {
    const lm = ctx.landmarks[i];
    const po = makePolyObstacle(lm.footprint);
    if (po) {
      landmarkPolys.push(po);
    } else {
      const fallbackR =
        lm.size === 'monumental' ? 14 : lm.size === 'large' ? 10 : lm.size === 'medium' ? 7 : 5;
      landmarkPoints.push({ x: lm.position[0], y: lm.position[1], r: fallbackR * scale });
    }
    const wings = lm.wings ?? [];
    for (let wi = 0; wi < wings.length; wi += 1) {
      const wo = makePolyObstacle(wings[wi]);
      if (wo) landmarkPolys.push(wo);
    }
  }

  const placed: PlacedTree[] = [];
  for (let i = 0; i < ctx.trees.length; i += 1) {
    const t = ctx.trees[i];
    placed.push({ x: t.position[0], y: t.position[1], r: t.radius });
  }

  const bCx = (bMinX + bMaxX) * 0.5;
  const bCy = (bMinY + bMaxY) * 0.5;
  const basis = resolveHarborSeaBasis(ctx.bounds, waters);
  const outerMinTanOffset = basis.halfTan * 0.54;

  const canPlace = (x: number, y: number, r: number): boolean => {
    if (x < minX || x > maxX || y < minY || y > maxY) return false;

    if (outerWall) {
      if (insidePolyWithMargin(x, y, outerWall, outerWall.wall.thickness + r + 2.8)) {
        return false;
      }
      if (outerWall.moat && insidePolyWithMargin(x, y, outerWall.moat, r + 2.8)) {
        return false;
      }
    } else {
      const alongTan = Math.abs((x - bCx) * basis.tanX + (y - bCy) * basis.tanY);
      if (alongTan < outerMinTanOffset) return false;
    }

    for (let i = 0; i < waters.length; i += 1) {
      const wf = waters[i];
      if (insidePolyWithMargin(x, y, wf, r + 2.5)) return false;
      for (let pi = 0; pi < wf.piers.length; pi += 1) {
        if (insidePolyWithMargin(x, y, wf.piers[pi], r + 2.5)) return false;
      }
      for (let bi = 0; bi < wf.bridges.length; bi += 1) {
        if (isPointInBridgeDeck(x, y, wf.bridges[bi], WETLAND_BRIDGE_END_PAD, r + 2.0)) return false;
      }
    }

    for (let i = 0; i < streetObs.length; i += 1) {
      const s = streetObs[i];
      const pad = r + 1.4;
      if (x < s.minX - pad || x > s.maxX + pad || y < s.minY - pad || y > s.maxY + pad) continue;
      const need = s.halfW + pad;
      if (pointToSegDistSq(x, y, s.ax, s.ay, s.bx, s.by) < need * need) return false;
    }

    for (let i = 0; i < blockObs.length; i += 1) {
      if (insidePolyWithMargin(x, y, blockObs[i], r + 1.5)) return false;
    }

    for (let i = 0; i < buildingObs.length; i += 1) {
      if (insidePolyWithMargin(x, y, buildingObs[i], r + 1.5)) return false;
    }

    for (let i = 0; i < landmarkPolys.length; i += 1) {
      if (insidePolyWithMargin(x, y, landmarkPolys[i], r + 2.5)) return false;
    }
    for (let i = 0; i < landmarkPoints.length; i += 1) {
      const lp = landmarkPoints[i];
      const need = lp.r + r + 2.5;
      const dx = x - lp.x;
      const dy = y - lp.y;
      if (dx * dx + dy * dy < need * need) return false;
    }

    for (let i = 0; i < placed.length; i += 1) {
      const p = placed[i];
      const need = p.r + r + 1.0;
      const dx = x - p.x;
      const dy = y - p.y;
      if (dx * dx + dy * dy < need * need) return false;
    }

    return true;
  };

  let added = 0;
  let clusterSeq = 0;

  const growGrove = (seedX: number, seedY: number, minCount: number, maxCount: number): void => {
    if (added >= MAX_WETLAND_TREES) return;
    const baseR = r2(rng.range(rMin, rMax));
    if (!canPlace(seedX, seedY, baseR)) return;

    clusterSeq += 1;
    const clusterId = `${WETLAND_CLUSTER_PREFIX}${clusterSeq}`;
    const target = Math.min(MAX_WETLAND_TREES - added, rng.nextInt(minCount, maxCount));
    const local: PlacedTree[] = [];

    const pushTree = (tx: number, ty: number, tr: number): void => {
      const pt = roundPt([tx, ty]);
      ctx.trees.push({
        position: pt,
        radius: tr,
        kind: 'grove',
        clusterId,
      });
      const rec: PlacedTree = { x: pt[0], y: pt[1], r: tr };
      placed.push(rec);
      local.push(rec);
      added += 1;
    };

    pushTree(seedX, seedY, baseR);

    let attempts = 0;
    const maxAttempts = target * 18;
    while (local.length < target && added < MAX_WETLAND_TREES && attempts < maxAttempts) {
      attempts += 1;
      const anchor = local[rng.nextInt(0, local.length - 1)];
      const tr = r2(rng.range(rMin, rMax));
      const ang = rng.range(0, Math.PI * 2);
      const stepDist = anchor.r + tr + rng.range(1.2, 4.6 * scale);
      const cx = anchor.x + Math.cos(ang) * stepDist;
      const cy = anchor.y + Math.sin(ang) * stepDist;
      if (canPlace(cx, cy, tr)) {
        pushTree(cx, cy, tr);
      }
    }
  };

  const findDryWingSeed = (side: -1 | 1, latFrac: number, seaStartFrac: number): Vec2 | null => {
    const lat = side * basis.halfTan * latFrac;
    const probeR = rMax;
    const seaMax = basis.halfSea * seaStartFrac;
    const seaMin = -basis.halfSea * 0.18;
    const step = Math.max(8, 12 * scale);

    for (let seaD = seaMax; seaD >= seaMin; seaD -= step) {
      const px = bCx + basis.tanX * lat + basis.seaX * seaD;
      const py = bCy + basis.tanY * lat + basis.seaY * seaD;
      if (canPlace(px, py, probeR)) {
        return [px, py];
      }
    }
    return null;
  };

  const wingFracs = [0.64, 0.72, 0.80, 0.87, 0.93];
  const sides: readonly (-1 | 1)[] = [-1, 1];
  for (let si = 0; si < wingFracs.length && added < MAX_WETLAND_TREES; si += 1) {
    for (let sd = 0; sd < sides.length && added < MAX_WETLAND_TREES; sd += 1) {
      const side = sides[sd];
      const latFrac = clamp(wingFracs[si] + rng.range(-0.025, 0.025), 0.58, 0.95);
      const seaStartFrac = rng.range(0.72, 0.92);
      const seed = findDryWingSeed(side, latFrac, seaStartFrac);
      if (seed) {
        growGrove(seed[0], seed[1], 3, 5);
      }
    }
  }
}

export function applyHarborMacro(ctx: MorphologyHookContext): void {
  const rng = ctx.rng.fork('harbor-macro');
  const waters = buildWaterObstacles(ctx.waterFeatures);
  const dockPolys = buildDockObstacles(ctx.blocks);
  const walls = buildWallCaches(ctx.walls);

  tagDryHarborPromenades(ctx, waters, dockPolys);
  plantCoastalWetlandGroves(ctx, waters, walls[0] ?? null, rng);
}
