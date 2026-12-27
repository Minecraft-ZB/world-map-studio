/**
 * World Map Studio — Street Layout Water, Moats, Sailboats, Walls, Gates, Bridges & Contours
 */

import type {
  BBox,
  CityLandmarkRingHint,
  StreetLayoutScene,
  StreetWallGate,
  StreetWallRing,
  StreetWaterFeature,
  Vec2,
} from '../../schema';
import {
  computeBridgeDimensions,
  jitterClosedRing,
  jitterPolyline,
  orientRingForNonZero,
  type DockedSailboat,
} from '../streetLayoutGeometry';
import {
  clampVal,
  computePolygonCentroid,
  expandRingOutward,
  isPolyNearClip,
  normalizeClosedRing,
  traceLine,
  tracePoly,
  type StreetLayoutPalette,
} from './streetCacheAndLod';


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
): { outer: Vec2[]; inner: Vec2[] } | null {
  if (!wall.hasMoat) return null;
  const thickness = Math.max(1.8 * unitScale + 1.1, wall.thickness || 7);
  const rawOuter =
    wall.moatOuterRing && wall.moatOuterRing.length >= 3
      ? wall.moatOuterRing
      : expandRingOutward(wall.outerRing, thickness * 0.85 + 15 * unitScale);
  const rawInner =
    wall.moatInnerRing && wall.moatInnerRing.length >= 3
      ? wall.moatInnerRing
      : expandRingOutward(wall.outerRing, thickness * 0.7);
  const outer = orientRingForNonZero(rawOuter, true);
  const inner = orientRingForNonZero(rawInner, false);
  if (outer.length < 3 || inner.length < 3) return null;
  return { outer, inner };
}

export interface WallRoleStyle {
  outer: string;
  core: string;
  crest: string;
  towerFill: string;
  towerStroke: string;
  thicknessMult: number;
  isPalace: boolean;
  isInner: boolean;
}

export function resolveWallRoleStyle(
  role: CityLandmarkRingHint,
  palette: StreetLayoutPalette,
): WallRoleStyle {
  if (role === 'palace') {
    return {
      outer: palette.palaceWallOuter,
      core: palette.palaceWallCore,
      crest: palette.palaceWallCrest,
      towerFill: palette.palaceTowerFill,
      towerStroke: palette.palaceTowerStroke,
      thicknessMult: 0.96,
      isPalace: true,
      isInner: false,
    };
  }
  if (role === 'inner' || role === 'middle') {
    return {
      outer: palette.innerWallOuter,
      core: palette.innerWallCore,
      crest: palette.innerWallCrest,
      towerFill: palette.innerTowerFill,
      towerStroke: palette.innerTowerStroke,
      thicknessMult: 1.08,
      isPalace: false,
      isInner: true,
    };
  }
  return {
    outer: palette.wallOuter,
    core: palette.wallCore,
    crest: palette.wallCrest,
    towerFill: palette.towerFill,
    towerStroke: palette.towerStroke,
    thicknessMult: 1.0,
    isPalace: false,
    isInner: false,
  };
}


export function drawBridgeCanvas(
  ctx: CanvasRenderingContext2D,
  bridge: NonNullable<StreetWaterFeature['bridges']>[number],
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale = 1,
): void {
  const [x, y] = bridge.position;
  const dims = computeBridgeDimensions(bridge, unitScale);
  const { halfLen, halfW, wingOut, wingDrop } = dims;
  const shX = Math.max(0.55, Math.min(2.0 * unitScale, halfW * 0.48));
  const shY = Math.max(0.65, Math.min(2.3 * unitScale, halfW * 0.56));
  const parapetW = Math.max(0.32, Math.min(halfW * 0.34, 1.35 * Math.min(unitScale, scaleComp)));

  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(bridge.angle);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Subtle drop shadow cast onto water strictly beneath the slim bridge span
  ctx.fillStyle = palette.bridgeShadow;
  ctx.fillRect(-halfLen + shX, -halfW + shY, halfLen * 2, halfW * 2);

  // Crisp narrow stone bridge deck flaring cleanly into splayed wing-wall abutments
  // so bank road approaches meet the masonry deck with zero visible gap or seam
  ctx.fillStyle = palette.bridgeDeck;
  ctx.beginPath();
  ctx.moveTo(-halfLen - wingOut, -halfW - wingDrop);
  ctx.lineTo(-halfLen, -halfW);
  ctx.lineTo(halfLen, -halfW);
  ctx.lineTo(halfLen + wingOut, -halfW - wingDrop);
  ctx.lineTo(halfLen + wingOut, halfW + wingDrop);
  ctx.lineTo(halfLen, halfW);
  ctx.lineTo(-halfLen, halfW);
  ctx.lineTo(-halfLen - wingOut, halfW + wingDrop);
  ctx.closePath();
  ctx.fill('nonzero');

  // Subtle vaulted masonry arch ribs & stone voussoir ticks along the deck
  ctx.strokeStyle = palette.bridgeParapet;
  ctx.globalAlpha = 0.28;
  ctx.lineWidth = Math.max(0.24, parapetW * 0.65);
  ctx.beginPath();
  ctx.moveTo(0, -halfW);
  ctx.lineTo(0, halfW);
  if (halfLen >= 9 * Math.max(0.5, unitScale)) {
    ctx.moveTo(-halfLen * 0.5, -halfW);
    ctx.lineTo(-halfLen * 0.5, halfW);
    ctx.moveTo(halfLen * 0.5, -halfW);
    ctx.lineTo(halfLen * 0.5, halfW);
  }
  ctx.stroke();
  ctx.globalAlpha = 1;

  // Flanking stone abutment pier caps at deck ends
  const pierR = Math.max(0.65, Math.min(2.2, parapetW * 1.15));
  ctx.fillStyle = palette.bridgeDeck;
  ctx.strokeStyle = palette.bridgeParapet;
  ctx.lineWidth = Math.max(0.25, parapetW * 0.72);
  for (const px of [-halfLen, halfLen]) {
    for (const py of [-halfW, halfW]) {
      ctx.beginPath();
      ctx.arc(px, py, pierR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  // Thin stone parapets with delicate splayed wing-wall abutments
  ctx.strokeStyle = palette.bridgeParapet;
  ctx.lineWidth = parapetW;
  ctx.beginPath();
  ctx.moveTo(-halfLen - wingOut, -halfW - wingDrop);
  ctx.lineTo(-halfLen, -halfW);
  ctx.lineTo(halfLen, -halfW);
  ctx.lineTo(halfLen + wingOut, -halfW - wingDrop);
  ctx.moveTo(-halfLen - wingOut, halfW + wingDrop);
  ctx.lineTo(-halfLen, halfW);
  ctx.lineTo(halfLen, halfW);
  ctx.lineTo(halfLen + wingOut, halfW + wingDrop);
  ctx.stroke();

  ctx.restore();
}

export function drawMoatRingCanvas(
  ctx: CanvasRenderingContext2D,
  wall: StreetWallRing,
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale = 1,
): void {
  const moat = resolveMoatRings(wall, unitScale);
  if (!moat) return;
  const wobbleAmp = clampVal(0.45 * unitScale, 0.2, 0.55);
  const outerJ = jitterClosedRing(moat.outer, `moat_o_${wall.outerRing.length}`, wobbleAmp, 16);
  const innerJ = jitterClosedRing(moat.inner, `moat_i_${wall.outerRing.length}`, wobbleAmp, 16);
  // Preserve winding strictly for `'nonzero'` annular fill (CW outer + CCW inner hole)
  const outer = orientRingForNonZero(outerJ, true);
  const inner = orientRingForNonZero(innerJ, false);
  if (outer.length < 3 || inner.length < 3) return;

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // Soft outer shallow bank wash
  ctx.beginPath();
  tracePoly(ctx, outer);
  ctx.strokeStyle = palette.moatShallow;
  ctx.lineWidth = Math.max(1.4, 4.2 * unitScale);
  ctx.globalAlpha = 0.45;
  ctx.stroke();

  // Strictly `'nonzero'` annular moat water fill (CW outer + CCW inner hole)
  ctx.globalAlpha = 1;
  ctx.beginPath();
  tracePoly(ctx, outer);
  tracePoly(ctx, inner);
  ctx.fillStyle = palette.moatFill;
  ctx.fill('nonzero');

  // Clipped copperplate bank watercolor darkening + parallel contour ripple hatching inside the moat!
  ctx.save();
  ctx.beginPath();
  tracePoly(ctx, outer);
  tracePoly(ctx, inner);
  ctx.clip('nonzero');

  // Bank watercolor darkening wash
  ctx.strokeStyle = palette.moatStroke;
  ctx.globalAlpha = 0.22;
  ctx.lineWidth = Math.max(2.6, 8.2 * unitScale);
  ctx.beginPath();
  tracePoly(ctx, outer);
  tracePoly(ctx, inner);
  ctx.stroke();

  // Fine parallel copperplate wave/ripple contour lines running along both moat walls
  ctx.strokeStyle = palette.moatShimmer;
  const rippleLW = Math.max(0.32, 0.85 * Math.min(unitScale, scaleComp));
  const rippleOffsets = [2.8, 6.2, 9.8];
  for (let ri = 0; ri < rippleOffsets.length; ri += 1) {
    ctx.globalAlpha = ri === 0 ? 0.56 : ri === 1 ? 0.38 : 0.24;
    ctx.lineWidth = rippleLW;
    ctx.setLineDash([
      Math.max(4, (11 + ri * 4) * unitScale),
      Math.max(2.8, (5.5 + ri * 3) * unitScale),
    ]);
    ctx.lineDashOffset = ri * 5.2 * unitScale;
    ctx.beginPath();
    tracePoly(ctx, outer);
    tracePoly(ctx, inner);
    ctx.stroke();
    // Draw at offset width band
    ctx.lineWidth = Math.max(0.35, rippleOffsets[ri] * unitScale);
    ctx.globalAlpha = 0.08;
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.restore();

  // Crisp sepia-slate outer & inner stone retaining bank outlines
  ctx.strokeStyle = palette.moatStroke;
  ctx.lineWidth = Math.max(0.45, 1.3 * Math.min(unitScale, scaleComp));
  ctx.beginPath();
  tracePoly(ctx, outer);
  tracePoly(ctx, inner);
  ctx.stroke();

  ctx.restore();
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
  const n = ring.length;
  if (n < 3) return null;
  let best: number | null = null;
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
      if (best === null || t < best) best = t;
    }
  }
  return best;
}

/**
 * Computes exact moat gate causeway geometry spanning 100% of `moatInnerRing -> moatOuterRing`
 * (with clean bank landings on both ends) so ZERO bare road or rail ever hangs over the moat!
 */
export function computeMoatCausewaySpan(
  wall: StreetWallRing,
  gate: StreetWallGate,
  wcx: number,
  wcy: number,
  thickness: number,
  unitScale: number,
): { outSign: 1 | -1; startX: number; endX: number; spanLen: number; halfW: number } {
  const [gx, gy] = gate.position;
  const cosA = Math.cos(gate.angle);
  const sinA = Math.sin(gate.angle);
  const dot = cosA * (gx - wcx) + sinA * (gy - wcy);
  const outSign: 1 | -1 = dot >= 0 ? 1 : -1;
  const dirX = cosA * outSign;
  const dirY = sinA * outSign;

  const moat = resolveMoatRings(wall, unitScale);
  const hitInner = moat ? rayDistanceToClosedRing(gate.position, dirX, dirY, moat.inner) : null;
  const hitOuter = moat ? rayDistanceToClosedRing(gate.position, dirX, dirY, moat.outer) : null;

  const fallbackInner = Math.max(thickness * 0.45, 2.2);
  const fallbackOuter = Math.max(
    fallbackInner + Math.max(12, 18 * unitScale),
    thickness * 0.85 + 17.5,
  );
  const dInner = hitInner !== null && hitInner < 60 ? hitInner : fallbackInner;
  const dOuter =
    hitOuter !== null && hitOuter > dInner + 1.5 && hitOuter < 90
      ? hitOuter
      : Math.max(dInner + 12, fallbackOuter);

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

export function drawMoatGateCausewayCanvas(
  ctx: CanvasRenderingContext2D,
  wall: StreetWallRing,
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale = 1,
): void {
  if (!wall.hasMoat || !wall.gates || wall.gates.length === 0) return;
  const [wcx, wcy] = computePolygonCentroid(wall.outerRing);
  const thickness = Math.max(1.8 * unitScale + 1.1, wall.thickness || 7);

  ctx.save();
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'round';

  for (let i = 0; i < wall.gates.length; i += 1) {
    const gate = wall.gates[i];
    const [gx, gy] = gate.position;
    const { startX, endX, spanLen, halfW } = computeMoatCausewaySpan(
      wall,
      gate,
      wcx,
      wcy,
      thickness,
      unitScale,
    );
    const shX = 1.6 * unitScale;
    const shY = 2.0 * unitScale;

    ctx.save();
    ctx.translate(gx, gy);
    ctx.rotate(gate.angle);

    ctx.fillStyle = palette.bridgeShadow;
    ctx.fillRect(startX + shX, -halfW + shY, spanLen, halfW * 2);

    ctx.fillStyle = palette.bridgeDeck;
    ctx.fillRect(startX, -halfW, spanLen, halfW * 2);

    ctx.strokeStyle = palette.bridgeParapet;
    ctx.lineWidth = Math.max(0.38, 1.4 * Math.min(unitScale, scaleComp));
    ctx.beginPath();
    ctx.moveTo(startX, -halfW);
    ctx.lineTo(endX, -halfW);
    ctx.moveTo(startX, halfW);
    ctx.lineTo(endX, halfW);
    ctx.stroke();

    ctx.restore();
  }

  ctx.restore();
}

export function drawDockedSailboatsCanvas(
  ctx: CanvasRenderingContext2D,
  boats: readonly DockedSailboat[],
  palette: StreetLayoutPalette,
  scaleComp: number,
): void {
  if (boats.length === 0) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (let i = 0; i < boats.length; i += 1) {
    const boat = boats[i];
    const halfL = boat.length * 0.5;
    const halfB = boat.beam * 0.5;

    ctx.save();
    ctx.translate(boat.position[0], boat.position[1]);
    ctx.rotate(boat.angle);

    // Subtle water wake / ripple halo
    ctx.strokeStyle = palette.sailWake;
    ctx.lineWidth = Math.max(0.75, 0.9 * scaleComp);
    ctx.beginPath();
    ctx.ellipse(0, 0, halfL + 1.8, halfB + 1.4, 0, 0, Math.PI * 2);
    ctx.stroke();

    // Soft hull shadow
    ctx.fillStyle = palette.bridgeShadow;
    ctx.beginPath();
    ctx.moveTo(halfL + 1.2, 1.4);
    ctx.quadraticCurveTo(halfL * 0.2 + 1.2, -halfB + 1.4, -halfL + 1.2, -halfB * 0.72 + 1.4);
    ctx.lineTo(-halfL + 1.2, halfB * 0.72 + 1.4);
    ctx.quadraticCurveTo(halfL * 0.2 + 1.2, halfB + 1.4, halfL + 1.2, 1.4);
    ctx.closePath();
    ctx.fill();

    // Pointed wooden hull
    ctx.fillStyle = palette.sailHull;
    ctx.strokeStyle = palette.sailHullStroke;
    ctx.lineWidth = Math.max(0.7, 0.85 * scaleComp);
    ctx.beginPath();
    ctx.moveTo(halfL, 0);
    ctx.quadraticCurveTo(halfL * 0.2, -halfB, -halfL, -halfB * 0.72);
    ctx.lineTo(-halfL, halfB * 0.72);
    ctx.quadraticCurveTo(halfL * 0.2, halfB, halfL, 0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    if (boat.hasSail) {
      // Billowing triangular canvas sail
      const sf = boat.sailFlip;
      ctx.fillStyle = palette.sailCanvas;
      ctx.strokeStyle = palette.sailCanvasStroke;
      ctx.lineWidth = Math.max(0.65, 0.8 * scaleComp);
      ctx.beginPath();
      ctx.moveTo(halfL * 0.38, -halfB * 0.1 * sf);
      ctx.quadraticCurveTo(0, halfB * 1.45 * sf, -halfL * 0.52, halfB * 0.28 * sf);
      ctx.lineTo(halfL * 0.1, -halfB * 0.35 * sf);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else {
      // Cross thwarts on open cargo skiff
      ctx.strokeStyle = palette.pierPlank;
      ctx.lineWidth = Math.max(0.6, 0.75 * scaleComp);
      ctx.beginPath();
      ctx.moveTo(-halfL * 0.3, -halfB * 0.6);
      ctx.lineTo(-halfL * 0.3, halfB * 0.6);
      ctx.moveTo(halfL * 0.15, -halfB * 0.55);
      ctx.lineTo(halfL * 0.15, halfB * 0.55);
      ctx.stroke();
    }

    // Tiny mast post dot
    ctx.fillStyle = palette.sailHullStroke;
    ctx.beginPath();
    ctx.arc(halfL * 0.08, 0, Math.max(0.85, 1.0 * scaleComp), 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  ctx.restore();
}


export function drawGateCanvas(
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

  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(0.55, 2.0 * strokeFactor);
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

  if (segments.length > 0) {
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

  // 5. Protruding corner bastions & watchtowers
  const bastionR = Math.max(1.5, thickness * (style.isInner ? 0.68 : 0.62));
  const bShX = 1.9 * unitScale;
  const bShY = 2.1 * unitScale;
  for (let i = 0; i < bastions.length; i += 1) {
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

  // 5b. Distinctive twin watergate towers at riverbank wall terminations (Paris 1572 style!)
  if (Array.isArray(wall.watergateTowers) && wall.watergateTowers.length > 0) {
    const wtR = Math.max(2.2, thickness * 0.95);
    for (let i = 0; i < wall.watergateTowers.length; i += 1) {
      const [wx, wy] = wall.watergateTowers[i];
      // Ground shadow
      ctx.fillStyle = palette.wallShadow;
      ctx.beginPath();
      ctx.arc(wx + bShX * 1.15, wy + bShY * 1.15, wtR * 1.06, 0, Math.PI * 2);
      ctx.fill();

      // Outer stone turret plinth & crenellated rim
      ctx.fillStyle = style.towerFill;
      ctx.strokeStyle = style.towerStroke;
      ctx.lineWidth = Math.max(0.42, 1.45 * strokeFactor);
      ctx.beginPath();
      ctx.arc(wx, wy, wtR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Weathered stone turret crown cap (muted copperplate harmony, zero bright neon rings)
      ctx.fillStyle = style.crest;
      ctx.globalAlpha = 0.72;
      ctx.beginPath();
      ctx.arc(wx, wy, wtR * 0.54, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;

      ctx.strokeStyle = style.towerStroke;
      ctx.globalAlpha = 0.65;
      ctx.lineWidth = Math.max(0.24, 0.75 * strokeFactor);
      ctx.beginPath();
      ctx.arc(wx, wy, wtR * 0.54, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;

      // Subtle sunlit stone finial dot
      ctx.fillStyle = '#e8dec5';
      ctx.beginPath();
      ctx.arc(wx - wtR * 0.14, wy - wtR * 0.14, Math.max(0.45, wtR * 0.18), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 6. Twin-tower barbican gatehouses at every gate opening
  for (let i = 0; i < wall.gates.length; i += 1) {
    drawGateCanvas(ctx, wall.gates[i], thickness, palette, scaleComp, style, unitScale);
  }

  ctx.restore();
}


export function drawMicroContoursCanvas(
  ctx: CanvasRenderingContext2D,
  layout: StreetLayoutScene,
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale: number,
  clipBounds?: BBox,
): void {
  const levels = layout.microContours;
  if (!levels || levels.length === 0) return;
  const strokeScale = Math.min(Math.max(0.55, unitScale), scaleComp);
  const minorW = Math.max(0.36, 0.82 * strokeScale);
  const indexW = Math.max(0.62, 1.32 * strokeScale);

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // Pass 0: Subtle hypsometric uplift tint inside closed high-ground contour loops
  const fillColor = palette.isUnderworld
    ? 'rgba(214, 178, 128, 0.035)'
    : 'rgba(138, 108, 72, 0.045)';
  ctx.fillStyle = fillColor;
  ctx.beginPath();
  let hasClosedLoop = false;
  for (let i = 0; i < levels.length; i += 1) {
    const lvl = levels[i];
    if (!lvl?.isIndex || !Array.isArray(lvl.polylines)) continue;
    for (let p = 0; p < lvl.polylines.length; p += 1) {
      const poly = lvl.polylines[p];
      if (poly.length < 4) continue;
      const dx = poly[0][0] - poly[poly.length - 1][0];
      const dy = poly[0][1] - poly[poly.length - 1][1];
      if (dx * dx + dy * dy > 36) continue;
      if (clipBounds && !isPolyNearClip(poly, clipBounds, 32)) continue;
      ctx.moveTo(poly[0][0], poly[0][1]);
      for (let k = 1; k < poly.length; k += 1) {
        ctx.lineTo(poly[k][0], poly[k][1]);
      }
      ctx.closePath();
      hasClosedLoop = true;
    }
  }
  if (hasClosedLoop) ctx.fill('nonzero');

  // Pass A: Thin delicate minor terrain contours
  ctx.strokeStyle = palette.microContourMinor;
  ctx.globalAlpha = 0.85;
  ctx.lineWidth = minorW;
  ctx.beginPath();
  for (let i = 0; i < levels.length; i += 1) {
    const lvl = levels[i];
    if (!lvl || lvl.isIndex || !Array.isArray(lvl.polylines)) continue;
    for (let p = 0; p < lvl.polylines.length; p += 1) {
      const poly = lvl.polylines[p];
      if (poly.length < 2) continue;
      if (clipBounds && !isPolyNearClip(poly, clipBounds, 32)) continue;
      traceLine(ctx, poly);
    }
  }
  ctx.stroke();

  // Pass B: Slightly bolder index terrain contours
  ctx.strokeStyle = palette.microContourIndex;
  ctx.globalAlpha = 0.92;
  ctx.lineWidth = indexW;
  ctx.beginPath();
  for (let i = 0; i < levels.length; i += 1) {
    const lvl = levels[i];
    if (!lvl?.isIndex || !Array.isArray(lvl.polylines)) continue;
    for (let p = 0; p < lvl.polylines.length; p += 1) {
      const poly = lvl.polylines[p];
      if (poly.length < 2) continue;
      if (clipBounds && !isPolyNearClip(poly, clipBounds, 32)) continue;
      traceLine(ctx, poly);
    }
  }
  ctx.stroke();

  ctx.restore();
}

/**
 * Renders the full structured settlement / multi-tier citadel / underworld / village
 * street layout onto a Canvas 2D context.
 */
