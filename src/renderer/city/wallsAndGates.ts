/**
 * World Map Studio — City Street Layout — Wall Ring Gate Segmentation, Moat Causeways & Fortification Canvas Renderer
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  CityLandmarkRingHint,
  StreetWallGate,
  StreetWallRing,
  Vec2,
} from '../../schema';
import { canvasBrush, drawRaisedCurtain } from './engraving';
import { jitterPolyline, orientRingForNonZero } from './geometry/ringMath';
import {
  clampVal,
  resolveWallRoleStyle,
  type StreetLayoutPalette,
  type WallRoleStyle,
} from './palette';
import { expandRingOutward, normalizeClosedRing, traceLine } from './sharedGeometry';

/**
 * Splits a closed city wall ring around each gate opening so roads and railways
 * pass cleanly THROUGH the open gates instead of being cut across by solid masonry.
 */
export function splitWallRingByGates(
  outerRing: readonly Vec2[],
  gates: readonly StreetWallGate[],
  thickness: number,
  unitScale = 1,
): Vec2[][] {
  const ring = normalizeClosedRing(outerRing);
  if (ring.length < 3) return [];

  if (!gates || gates.length === 0) {
    return [[...ring, ring[0]]];
  }

  // Carve clean opening matching twin gatehouse tower span so solid wall curtain NEVER crosses road
  const gapRadius = Math.max(6.0, Math.max(13.0 * unitScale, thickness * 1.9));
  const gapRadiusSq = gapRadius * gapRadius;
  const polylines: Vec2[][] = [];
  let current: Vec2[] = [];

  const flushCurrent = (): void => {
    if (current.length >= 2) {
      polylines.push(current);
    }
    current = [];
  };

  const n = ring.length;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLenSq = dx * dx + dy * dy;
    if (segLenSq < 1e-4) continue;

    const blocked: Array<[number, number]> = [];
    for (let g = 0; g < gates.length; g += 1) {
      const [gx, gy] = gates[g].position;
      const fx = a[0] - gx;
      const fy = a[1] - gy;
      const B = 2 * (fx * dx + fy * dy);
      const C = fx * fx + fy * fy - gapRadiusSq;
      const disc = B * B - 4 * segLenSq * C;
      if (disc <= 0) continue;
      const sqrtD = Math.sqrt(disc);
      const t0 = Math.max(0, (-B - sqrtD) / (2 * segLenSq));
      const t1 = Math.min(1, (-B + sqrtD) / (2 * segLenSq));
      if (t1 - t0 > 1e-4) {
        blocked.push([t0, t1]);
      }
    }

    if (blocked.length === 0) {
      if (current.length === 0) {
        current.push([a[0], a[1]], [b[0], b[1]]);
      } else {
        current.push([b[0], b[1]]);
      }
      continue;
    }

    blocked.sort((u, v) => u[0] - v[0]);
    const merged: Array<[number, number]> = [blocked[0]];
    for (let k = 1; k < blocked.length; k += 1) {
      const prev = merged[merged.length - 1];
      if (blocked[k][0] <= prev[1] + 1e-4) {
        prev[1] = Math.max(prev[1], blocked[k][1]);
      } else {
        merged.push(blocked[k]);
      }
    }

    let cursor = 0;
    for (let k = 0; k < merged.length; k += 1) {
      const [b0, b1] = merged[k];
      if (b0 > cursor + 1e-4) {
        const p0: Vec2 = [a[0] + dx * cursor, a[1] + dy * cursor];
        const p1: Vec2 = [a[0] + dx * b0, a[1] + dy * b0];
        if (current.length === 0) {
          current.push(p0, p1);
        } else {
          const prev = current[current.length - 1];
          if (Math.hypot(prev[0] - p0[0], prev[1] - p0[1]) > 0.5) {
            current.push(p0);
          }
          current.push(p1);
        }
      }
      flushCurrent();
      cursor = Math.max(cursor, b1);
    }

    if (cursor < 1 - 1e-4) {
      const p0: Vec2 = [a[0] + dx * cursor, a[1] + dy * cursor];
      const p1: Vec2 = [b[0], b[1]];
      current.push(p0, p1);
    }
  }
  flushCurrent();

  if (polylines.length >= 2) {
    const first = polylines[0];
    const last = polylines[polylines.length - 1];
    const endPt = last[last.length - 1];
    const startPt = first[0];
    if (Math.hypot(endPt[0] - startPt[0], endPt[1] - startPt[1]) <= 0.75) {
      polylines[0] = [...last.slice(0, -1), ...first];
      polylines.pop();
    }
  }

  return polylines;
}

function splitPolylineByGates(
  polyline: readonly Vec2[],
  gates: readonly StreetWallGate[],
  thickness: number,
  unitScale = 1,
): Vec2[][] {
  if (polyline.length < 2) return [];
  if (!gates || gates.length === 0) {
    return [polyline.map((p) => [p[0], p[1]] as Vec2)];
  }

  const gapRadius = Math.max(6.0, Math.max(13.0 * unitScale, thickness * 1.9));
  const gapRadiusSq = gapRadius * gapRadius;
  const polylines: Vec2[][] = [];
  let current: Vec2[] = [];

  const flushCurrent = (): void => {
    if (current.length >= 2) {
      polylines.push(current);
    }
    current = [];
  };

  for (let i = 0; i + 1 < polyline.length; i += 1) {
    const a = polyline[i];
    const b = polyline[i + 1];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLenSq = dx * dx + dy * dy;
    if (segLenSq < 1e-4) continue;

    const blocked: Array<[number, number]> = [];
    for (let g = 0; g < gates.length; g += 1) {
      const [gx, gy] = gates[g].position;
      const fx = a[0] - gx;
      const fy = a[1] - gy;
      const B = 2 * (fx * dx + fy * dy);
      const C = fx * fx + fy * fy - gapRadiusSq;
      const disc = B * B - 4 * segLenSq * C;
      if (disc <= 0) continue;
      const sqrtD = Math.sqrt(disc);
      const t0 = Math.max(0, (-B - sqrtD) / (2 * segLenSq));
      const t1 = Math.min(1, (-B + sqrtD) / (2 * segLenSq));
      if (t1 - t0 > 1e-4) {
        blocked.push([t0, t1]);
      }
    }

    if (blocked.length === 0) {
      if (current.length === 0) {
        current.push([a[0], a[1]], [b[0], b[1]]);
      } else {
        current.push([b[0], b[1]]);
      }
      continue;
    }

    blocked.sort((u, v) => u[0] - v[0]);
    const merged: Array<[number, number]> = [blocked[0]];
    for (let k = 1; k < blocked.length; k += 1) {
      const prev = merged[merged.length - 1];
      if (blocked[k][0] <= prev[1] + 1e-4) {
        prev[1] = Math.max(prev[1], blocked[k][1]);
      } else {
        merged.push(blocked[k]);
      }
    }

    let cursor = 0;
    for (let k = 0; k < merged.length; k += 1) {
      const [b0, b1] = merged[k];
      if (b0 > cursor + 1e-4) {
        const p0: Vec2 = [a[0] + dx * cursor, a[1] + dy * cursor];
        const p1: Vec2 = [a[0] + dx * b0, a[1] + dy * b0];
        if (current.length === 0) {
          current.push(p0, p1);
        } else {
          const prev = current[current.length - 1];
          if (Math.hypot(prev[0] - p0[0], prev[1] - p0[1]) > 0.5) {
            current.push(p0);
          }
          current.push(p1);
        }
      }
      flushCurrent();
      cursor = Math.max(cursor, b1);
    }

    if (cursor < 1 - 1e-4) {
      const p0: Vec2 = [a[0] + dx * cursor, a[1] + dy * cursor];
      const p1: Vec2 = [b[0], b[1]];
      current.push(p0, p1);
    }
  }
  flushCurrent();
  return polylines;
}

export function resolveWallDrawSegments(
  wall: StreetWallRing,
  thickness: number,
  unitScale = 1,
): Vec2[][] {
  if (Array.isArray(wall.segments) && wall.segments.length > 0) {
    const out: Vec2[][] = [];
    for (let i = 0; i < wall.segments.length; i += 1) {
      const seg = wall.segments[i];
      if (!Array.isArray(seg) || seg.length < 2) continue;
      const split = splitPolylineByGates(seg, wall.gates, thickness, unitScale);
      for (let k = 0; k < split.length; k += 1) {
        if (split[k].length >= 2) out.push(split[k]);
      }
    }
    if (out.length > 0) return out;
  }
  return splitWallRingByGates(wall.outerRing, wall.gates, thickness, unitScale);
}

/**
 * Selects spaced corner bastion tower positions along the city wall ring,
 * keeping clear of gate openings.
 */
export function selectWallBastionPoints(
  outerRing: readonly Vec2[],
  gates: readonly StreetWallGate[],
  thickness: number,
  unitScale = 1,
): Vec2[] {
  const ring = normalizeClosedRing(outerRing);
  if (ring.length < 3) return [];

  const gateClearance = Math.max(20 * unitScale, thickness * 2.3);
  const minTowerSpacing = Math.max(20, 54 * unitScale);
  const towers: Vec2[] = [];

  for (let i = 0; i < ring.length; i += 1) {
    const pt = ring[i];
    let nearGate = false;
    for (let g = 0; g < gates.length; g += 1) {
      const gp = gates[g].position;
      if (Math.hypot(pt[0] - gp[0], pt[1] - gp[1]) < gateClearance) {
        nearGate = true;
        break;
      }
    }
    if (nearGate) continue;

    let tooClose = false;
    for (let t = 0; t < towers.length; t += 1) {
      if (Math.hypot(pt[0] - towers[t][0], pt[1] - towers[t][1]) < minTowerSpacing) {
        tooClose = true;
        break;
      }
    }
    if (!tooClose) {
      towers.push(pt);
    }
  }
  return towers;
}

export function resolveMoatRings(
  wall: StreetWallRing,
  unitScale = 1,
): { outer: Vec2[]; inner: Vec2[] | null } | null {
  if (!wall.hasMoat) return null;
  const hasExplicitOuter = Boolean(wall.moatOuterRing && wall.moatOuterRing.length >= 3);
  const hasExplicitInner = Boolean(wall.moatInnerRing && wall.moatInnerRing.length >= 3);
  // Closed C-shaped water-band moat (e.g. coastal fortress hugging landward bastion wall without spanning open bay)
  if (hasExplicitOuter && !hasExplicitInner) {
    const outer = orientRingForNonZero(wall.moatOuterRing!, true);
    return outer.length >= 3 ? { outer, inner: null } : null;
  }
  const thickness = Math.max(1.8 * unitScale + 1.1, wall.thickness || 7);
  const rawOuter = hasExplicitOuter
    ? wall.moatOuterRing!
    : expandRingOutward(wall.outerRing, thickness * 0.85 + 15 * unitScale);
  const rawInner = hasExplicitInner
    ? wall.moatInnerRing!
    : expandRingOutward(wall.outerRing, thickness * 0.7);
  const outer = orientRingForNonZero(rawOuter, true);
  const inner = orientRingForNonZero(rawInner, false);
  if (outer.length < 3 || inner.length < 3) return null;
  return { outer, inner };
}

function pointInClosedRing(pt: Vec2, ring: readonly Vec2[]): boolean {
  const n = ring.length;
  if (n < 3) return false;
  const px = pt[0];
  const py = pt[1];
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Finds all distinct positive ray intersection distances from `origin` along unit direction
 * `(dx, dy)` to edges of closed `ring`, sorted ascending.
 */
function rayAllDistancesToClosedRing(
  origin: Vec2,
  dx: number,
  dy: number,
  ring: readonly Vec2[],
): number[] {
  const n = ring.length;
  if (n < 3) return [];
  const hits: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const sx = b[0] - a[0];
    const sy = b[1] - a[1];
    const denom = dx * sy - dy * sx;
    if (Math.abs(denom) < 1e-8) continue;
    const qpx = a[0] - origin[0];
    const qpy = a[1] - origin[1];
    const t = (qpx * sy - qpy * sx) / denom;
    const u = (qpx * dy - qpy * dx) / denom;
    if (t > 0.25 && u >= -1e-4 && u <= 1 + 1e-4) {
      hits.push(t);
    }
  }
  if (hits.length <= 1) return hits;
  hits.sort((u, v) => u - v);
  const deduped: number[] = [hits[0]];
  for (let i = 1; i < hits.length; i += 1) {
    if (hits[i] - deduped[deduped.length - 1] > 0.5) {
      deduped.push(hits[i]);
    }
  }
  return deduped;
}

/**
 * Finds the exact positive ray intersection distance from `origin` along unit direction
 * `(dx, dy)` to any edge of closed `ring` (returns `null` if no forward hit).
 */
function rayDistanceToClosedRing(
  origin: Vec2,
  dx: number,
  dy: number,
  ring: readonly Vec2[],
): number | null {
  const hits = rayAllDistancesToClosedRing(origin, dx, dy, ring);
  return hits.length > 0 ? hits[0] : null;
}

/**
 * Computes exact moat gate causeway geometry spanning 100% of `moatInnerRing -> moatOuterRing`
 * (or entering/exiting a closed C-shaped ribbon moat) with clean bank landings on both ends.
 * Returns `null` for harbor gates or gates facing open bay water where no moat ribbon exists.
 */
export function computeMoatCausewaySpan(
  wall: StreetWallRing,
  gate: StreetWallGate,
  wcx: number,
  wcy: number,
  thickness: number,
  unitScale: number,
): { outSign: 1 | -1; startX: number; endX: number; spanLen: number; halfW: number } | null {
  if (gate.kind === 'harbor_gate') return null;
  const moat = resolveMoatRings(wall, unitScale);
  if (!moat) return null;

  const [gx, gy] = gate.position;
  const cosA = Math.cos(gate.angle);
  const sinA = Math.sin(gate.angle);
  const probeDist = Math.max(4, thickness);
  const plusInside = pointInClosedRing([gx + cosA * probeDist, gy + sinA * probeDist], wall.outerRing);
  const minusInside = pointInClosedRing([gx - cosA * probeDist, gy - sinA * probeDist], wall.outerRing);
  let outSign: 1 | -1;
  if (plusInside !== minusInside) {
    outSign = plusInside ? -1 : 1;
  } else {
    const dot = cosA * (gx - wcx) + sinA * (gy - wcy);
    outSign = dot >= 0 ? 1 : -1;
  }
  const dirX = cosA * outSign;
  const dirY = sinA * outSign;

  let dInner: number;
  let dOuter: number;

  if (!moat.inner) {
    // Closed C-shaped ribbon moat: raycast entry + exit across `moat.outer` only;
    // skip gates on the open bay / harbor side where the ribbon terminates.
    const hits = rayAllDistancesToClosedRing(gate.position, dirX, dirY, moat.outer);
    const gateInsideRibbon = pointInClosedRing(gate.position, moat.outer);
    if (gateInsideRibbon) {
      if (hits.length < 1 || hits[0] <= 1.5 || hits[0] >= 70) return null;
      dInner = 0.5;
      dOuter = hits[0];
    } else {
      if (hits.length < 2 || hits[0] >= 55 || hits[1] <= hits[0] + 1.5 || hits[1] >= 95 || hits[1] - hits[0] >= 65) {
        return null;
      }
      dInner = hits[0];
      dOuter = hits[1];
    }
  } else {
    const hitInner = rayDistanceToClosedRing(gate.position, dirX, dirY, moat.inner);
    const hitOuter = rayDistanceToClosedRing(gate.position, dirX, dirY, moat.outer);
    const fallbackInner = Math.max(thickness * 0.45, 2.2);
    const fallbackOuter = Math.max(
      fallbackInner + Math.max(12, 18 * unitScale),
      thickness * 0.85 + 17.5,
    );
    dInner = hitInner !== null && hitInner < 60 ? hitInner : fallbackInner;
    dOuter =
      hitOuter !== null && hitOuter > dInner + 1.5 && hitOuter < 90
        ? hitOuter
        : Math.max(dInner + 12, fallbackOuter);
  }

  const innerLanding = Math.max(0.8, thickness * 0.35);
  const outerLanding = Math.max(2.0, 2.8 * Math.max(0.55, unitScale));
  const nearDist = Math.max(0, dInner - innerLanding);
  const farDist = dOuter + outerLanding;
  const startX = outSign > 0 ? nearDist : -farDist;
  const endX = outSign > 0 ? farDist : -nearDist;
  const spanLen = Math.max(4, endX - startX);
  const halfW = Math.max(2.6, Math.max(6.2 * unitScale, thickness * 0.82));
  return { outSign, startX, endX, spanLen, halfW };
}

function drawGateCanvas(
  ctx: CanvasRenderingContext2D,
  gate: StreetWallGate,
  wallThickness: number,
  palette: StreetLayoutPalette,
  scaleComp: number,
  wallStyle?: WallRoleStyle,
  unitScale = 1,
): void {
  const [gx, gy] = gate.position;
  const span = Math.max(5.2, Math.max(12.5 * unitScale, wallThickness * 1.48));
  const towerR = Math.max(2.35, wallThickness * (wallStyle?.isInner ? 0.72 : 0.66));
  const tFill = wallStyle?.towerFill ?? palette.towerFill;
  const tStroke = wallStyle?.towerStroke ?? palette.towerStroke;
  const isPalace = Boolean(wallStyle?.isPalace);
  const shX = 1.8 * unitScale;
  const shY = 2.0 * unitScale;
  const strokeFactor = Math.min(unitScale, scaleComp);

  ctx.save();
  ctx.translate(gx, gy);
  ctx.rotate(gate.angle);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const accent =
    gate.kind === 'rail_gate'
      ? palette.railGateAccent
      : gate.kind === 'harbor_gate'
        ? palette.harborGateAccent
        : isPalace
          ? palette.palaceWallCrest
          : palette.gateStroke;

  // Clean open road gate passage flanked by narrow recessed stone threshold jambs
  // (NEVER draw an opaque solid wall bar across the open road between twin gate towers!)
  const jambHalfY = Math.max(1.5, span - towerR * 0.72);
  ctx.strokeStyle = wallStyle?.outer ?? palette.wallOuter;
  ctx.lineWidth = Math.max(0.28, 0.85 * strokeFactor);
  ctx.beginPath();
  ctx.moveTo(-towerR * 0.65, -jambHalfY);
  ctx.lineTo(towerR * 0.65, -jambHalfY);
  ctx.moveTo(-towerR * 0.65, jambHalfY);
  ctx.lineTo(towerR * 0.65, jambHalfY);
  ctx.stroke();

  for (const side of [-1, 1] as const) {
    const ty = side * span;
    if (isPalace) {
      // Ornate square imperial gatehouse towers
      const sq = towerR * 1.05;
      ctx.fillStyle = palette.wallShadow;
      ctx.fillRect(-sq + shX, ty - sq + shY, sq * 2, sq * 2);

      ctx.fillStyle = tFill;
      ctx.strokeStyle = tStroke;
      ctx.lineWidth = Math.max(0.38, 1.35 * strokeFactor);
      ctx.fillRect(-sq, ty - sq, sq * 2, sq * 2);
      ctx.strokeRect(-sq, ty - sq, sq * 2, sq * 2);

      ctx.strokeStyle = palette.palaceWallCrest;
      ctx.lineWidth = Math.max(0.28, 1.0 * strokeFactor);
      ctx.strokeRect(-sq * 0.56, ty - sq * 0.56, sq * 1.12, sq * 1.12);
    } else {
      ctx.fillStyle = palette.wallShadow;
      ctx.beginPath();
      ctx.arc(shX, ty + shY, towerR, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = tFill;
      ctx.strokeStyle = tStroke;
      ctx.lineWidth = Math.max(0.36, 1.3 * strokeFactor);
      ctx.beginPath();
      ctx.arc(0, ty, towerR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Inner conical roof cap dot for 2.5D depth
      ctx.fillStyle = wallStyle?.crest ?? palette.wallCrest;
      ctx.beginPath();
      ctx.arc(-towerR * 0.16, ty - towerR * 0.16, towerR * 0.32, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Overhead twin-towered gatehouse gallery lintel (`双阙城门楼` bridge arch spanning the gate opening)
  ctx.fillStyle = tFill;
  ctx.globalAlpha = 0.92;
  const lintelHalfW = Math.max(0.75, towerR * 0.42);
  ctx.fillRect(-lintelHalfW, -span + towerR * 0.4, lintelHalfW * 2, (span - towerR * 0.4) * 2);
  ctx.globalAlpha = 1;
  ctx.strokeStyle = tStroke;
  ctx.lineWidth = Math.max(0.28, 0.95 * strokeFactor);
  ctx.strokeRect(-lintelHalfW, -span + towerR * 0.4, lintelHalfW * 2, (span - towerR * 0.4) * 2);

  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(0.55, 1.85 * strokeFactor);
  ctx.beginPath();
  ctx.moveTo(-towerR * 0.55, -span + towerR * 0.5);
  ctx.quadraticCurveTo(towerR * 0.48, 0, -towerR * 0.55, span - towerR * 0.5);
  ctx.stroke();

  if (gate.kind === 'rail_gate') {
    const railGap = Math.max(0.8, 2.4 * unitScale);
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.35, 1.25 * strokeFactor);
    ctx.beginPath();
    ctx.moveTo(-towerR * 1.35, -railGap);
    ctx.lineTo(towerR * 1.35, -railGap);
    ctx.moveTo(-towerR * 1.35, railGap);
    ctx.lineTo(towerR * 1.35, railGap);
    ctx.stroke();
  } else if (gate.kind === 'harbor_gate') {
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.35, 1.25 * strokeFactor);
    ctx.beginPath();
    ctx.moveTo(towerR * 0.2, -span * 0.45);
    ctx.lineTo(towerR * 0.9, 0);
    ctx.lineTo(towerR * 0.2, span * 0.45);
    ctx.stroke();
  }

  ctx.restore();
}

export function drawWallRingCanvas(
  ctx: CanvasRenderingContext2D,
  wall: StreetWallRing,
  role: CityLandmarkRingHint,
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale = 1,
  bird = false,
): void {
  const style = resolveWallRoleStyle(role, palette);
  const thickness = Math.max(1.8 * unitScale + 1.1, (wall.thickness || 7) * style.thicknessMult);
  const hasRiverSegments = Array.isArray(wall.segments) && wall.segments.some((s) => s.length >= 2);
  const rawSegments = resolveWallDrawSegments(wall, thickness, unitScale);
  // Subtle hand-drawn weathered masonry pen wobble along fortification curtains
  const wallAmp = clampVal(0.48 * unitScale, 0.2, 0.62);
  const segments = rawSegments.map((seg, si) =>
    jitterPolyline(seg, `wall_${role}_${si}_${seg.length}`, wallAmp, 16, false),
  );
  const bastions =
    wall.bastions && wall.bastions.length > 0
      ? wall.bastions
      : hasRiverSegments
        ? []
        : selectWallBastionPoints(wall.outerRing, wall.gates, thickness, unitScale);
  const shX = 2.4 * unitScale;
  const shY = 2.9 * unitScale;
  const strokeFactor = Math.min(unitScale, scaleComp);

  ctx.save();
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'round';

  if (bird) drawRaisedCurtain(canvasBrush(ctx),segments,bastions,thickness,style.isInner);
  else if (segments.length > 0) {
    // 1. Soft translucent SE wall cast shadow
    ctx.strokeStyle = palette.wallShadow;
    ctx.lineWidth = thickness + Math.max(0.8, 2.6 * unitScale);
    ctx.beginPath();
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      ctx.moveTo(seg[0][0] + shX, seg[0][1] + shY);
      for (let k = 1; k < seg.length; k += 1) {
        ctx.lineTo(seg[k][0] + shX, seg[k][1] + shY);
      }
    }
    ctx.stroke();

    // 2. Refined hand-inked aged sepia stone outer outline (never loud thick double-line hoops!)
    ctx.strokeStyle = style.outer;
    ctx.lineWidth = thickness + Math.max(0.55, 1.45 * unitScale);
    ctx.beginPath();
    for (let i = 0; i < segments.length; i += 1) {
      traceLine(ctx, segments[i]);
    }
    ctx.stroke();

    // 3. Weathered warm dressed stone masonry parapet fill
    ctx.strokeStyle = style.core;
    ctx.lineWidth = Math.max(0.95, thickness - Math.max(0.28, 0.55 * unitScale));
    ctx.beginPath();
    for (let i = 0; i < segments.length; i += 1) {
      traceLine(ctx, segments[i]);
    }
    ctx.stroke();

    // 4. Delicate pale stone crenellation ticks along parapet crest
    ctx.strokeStyle = style.crest;
    ctx.globalAlpha = 0.72;
    ctx.lineWidth = Math.max(0.32, thickness * (style.isPalace ? 0.24 : 0.18));
    ctx.setLineDash(
      style.isPalace
        ? [Math.max(1.5, 5.4 * unitScale), Math.max(1.2, 3.0 * unitScale)]
        : [Math.max(1.3, 3.8 * unitScale), Math.max(1.3, 3.8 * unitScale)],
    );
    ctx.beginPath();
    for (let i = 0; i < segments.length; i += 1) {
      traceLine(ctx, segments[i]);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  // 5. Protruding corner bastions & watchtowers (crisp 1.36–1.48x wall thickness — goodbye giant round balls!)
  const bastionR = Math.max(1.4, thickness * (style.isInner ? 0.72 : 0.68));
  const bShX = 1.9 * unitScale;
  const bShY = 2.1 * unitScale;
  for (let i = 0; !bird && i < bastions.length; i += 1) {
    const [bx, by] = bastions[i];
    if (style.isPalace) {
      // Square imperial palace watchtower (`角楼`) with gilded roof trim
      const sq = bastionR * 1.02;
      ctx.fillStyle = palette.wallShadow;
      ctx.fillRect(bx - sq + bShX, by - sq + bShY, sq * 2, sq * 2);

      ctx.fillStyle = style.towerFill;
      ctx.strokeStyle = style.towerStroke;
      ctx.lineWidth = Math.max(0.38, 1.35 * strokeFactor);
      ctx.fillRect(bx - sq, by - sq, sq * 2, sq * 2);
      ctx.strokeRect(bx - sq, by - sq, sq * 2, sq * 2);

      ctx.strokeStyle = style.crest;
      ctx.lineWidth = Math.max(0.28, 1.0 * strokeFactor);
      ctx.strokeRect(bx - sq * 0.54, by - sq * 0.54, sq * 1.08, sq * 1.08);
    } else {
      ctx.fillStyle = palette.wallShadow;
      ctx.beginPath();
      ctx.arc(bx + bShX, by + bShY, bastionR, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = style.towerFill;
      ctx.strokeStyle = style.towerStroke;
      ctx.lineWidth = Math.max(0.36, 1.3 * strokeFactor);
      ctx.beginPath();
      ctx.arc(bx, by, bastionR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Inner parapet collar on inner city bastions
      if (style.isInner) {
        ctx.strokeStyle = style.crest;
        ctx.lineWidth = Math.max(0.26, 0.92 * strokeFactor);
        ctx.beginPath();
        ctx.arc(bx, by, bastionR * 0.54, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  }

  // 5b. Projecting square / horse-face riverbank Watergate Bastions (`方形/马面形临江水门敌台` — zero blunt open ends!)
  // Auto-collect explicit `wall.watergateTowers` PLUS any unjoined open segment endpoint not capped by a gate!
  const watergateList: Vec2[] = Array.isArray(wall.watergateTowers) ? wall.watergateTowers.slice() : [];
  if (Array.isArray(wall.segments) && wall.segments.length > 0) {
    const openEnds: Vec2[] = [];
    for (let si = 0; si < wall.segments.length; si += 1) {
      const seg = wall.segments[si];
      if (!Array.isArray(seg) || seg.length < 2) continue;
      openEnds.push(seg[0], seg[seg.length - 1]);
    }
    const gateSkipR = Math.max(8.5, thickness * 2.2);
    for (let i = 0; i < openEnds.length; i += 1) {
      const ep = openEnds[i];
      let joined = false;
      for (let j = 0; j < openEnds.length; j += 1) {
        if (i !== j && Math.hypot(ep[0] - openEnds[j][0], ep[1] - openEnds[j][1]) <= 3.5) {
          joined = true;
          break;
        }
      }
      if (joined) continue;
      if (wall.gates.some((g) => Math.hypot(ep[0] - g.position[0], ep[1] - g.position[1]) <= gateSkipR)) continue;
      if (watergateList.some((t) => Math.hypot(ep[0] - t[0], ep[1] - t[1]) <= 4.5)) continue;
      watergateList.push(ep);
    }
  }

  if (watergateList.length > 0) {
    const halfL = Math.max(2.9, thickness * 1.18);
    const halfW = Math.max(2.6, thickness * 1.12);
    const nose = Math.max(1.4, halfL * 0.46);
    for (let i = 0; i < watergateList.length; i += 1) {
      const [wx, wy] = watergateList[i];
      // Orient bastion cleanly along the terminating wall segment tangent pointing toward the river/quay!
      let orientAng = 0;
      let bestEndD = Infinity;
      const sourceSegs =
        Array.isArray(wall.segments) && wall.segments.length > 0 ? wall.segments : rawSegments;
      for (let si = 0; si < sourceSegs.length; si += 1) {
        const seg = sourceSegs[si];
        if (seg.length < 2) continue;
        const dStart = Math.hypot(seg[0][0] - wx, seg[0][1] - wy);
        if (dStart < bestEndD) {
          bestEndD = dStart;
          orientAng = Math.atan2(seg[0][1] - seg[1][1], seg[0][0] - seg[1][0]);
        }
        const last = seg.length - 1;
        const dEnd = Math.hypot(seg[last][0] - wx, seg[last][1] - wy);
        if (dEnd < bestEndD) {
          bestEndD = dEnd;
          orientAng = Math.atan2(seg[last][1] - seg[last - 1][1], seg[last][0] - seg[last - 1][0]);
        }
      }

      ctx.save();
      ctx.translate(wx, wy);
      ctx.rotate(orientAng);
      ctx.lineJoin = 'miter';
      ctx.miterLimit = 3;

      // Crisp mitered horse-face pentagonal masonry bastion silhouette (90° square rear shoulders + projecting prow)
      const traceBastionShape = (ox: number, oy: number): void => {
        ctx.beginPath();
        ctx.moveTo(-halfL * 0.72 + ox, -halfW + oy);
        ctx.lineTo(halfL * 0.55 + ox, -halfW + oy);
        ctx.lineTo(halfL + nose + ox, -halfW * 0.44 + oy);
        ctx.lineTo(halfL + nose + ox, halfW * 0.44 + oy);
        ctx.lineTo(halfL * 0.55 + ox, halfW + oy);
        ctx.lineTo(-halfL * 0.72 + ox, halfW + oy);
        ctx.closePath();
      };

      // SE cast shadow (rotated into local frame)
      const cosO = Math.cos(-orientAng);
      const sinO = Math.sin(-orientAng);
      const lShX = bShX * cosO - bShY * sinO;
      const lShY = bShX * sinO + bShY * cosO;
      traceBastionShape(lShX, lShY);
      ctx.fillStyle = palette.wallShadow;
      ctx.fill('nonzero');

      // Dressed stone outer masonry plinth
      traceBastionShape(0, 0);
      ctx.fillStyle = style.towerFill;
      ctx.fill('nonzero');
      ctx.strokeStyle = style.towerStroke;
      ctx.lineWidth = Math.max(0.5, 1.5 * strokeFactor);
      ctx.stroke();

      // Inner stepped square watchtower platform + 2.5D pitched roof shade
      const inL = halfL * 0.52;
      const inW = halfW * 0.58;
      ctx.fillStyle = style.crest;
      ctx.globalAlpha = 0.85;
      ctx.fillRect(-inL * 0.85, -inW, inL * 2.05, inW * 2);
      ctx.fillStyle = style.core;
      ctx.globalAlpha = 0.36;
      ctx.fillRect(-inL * 0.85, 0, inL * 2.05, inW);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = style.towerStroke;
      ctx.globalAlpha = 0.78;
      ctx.lineWidth = Math.max(0.28, 0.85 * strokeFactor);
      ctx.strokeRect(-inL * 0.85, -inW, inL * 2.05, inW * 2);
      ctx.globalAlpha = 1;

      // Crisp pitched bastion watchtower roof ridge crest highlight
      ctx.strokeStyle = '#efe5ce';
      ctx.lineWidth = Math.max(0.32, 0.85 * strokeFactor);
      ctx.beginPath();
      ctx.moveTo(-inL * 0.62, 0);
      ctx.lineTo(inL * 0.95, 0);
      ctx.stroke();

      ctx.restore();
    }
  }

  // 6. Twin-tower barbican gatehouses at every gate opening
  for (let i = 0; i < wall.gates.length; i += 1) {
    drawGateCanvas(ctx, wall.gates[i], thickness, palette, scaleComp, style, unitScale);
  }

  ctx.restore();
}
