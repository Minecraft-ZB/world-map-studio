/**
 * World Map Studio — City Street Layout — Bridges, Sailboats, Water Ripples, Quays, Orchards & Trees Geometry
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  StreetLayoutScene,
  StreetSegment,
  StreetWaterFeature,
  Vec2,
} from '../../../schema';
import {
  cleanOpenRing,
  computeAreaCentroid,
  computeRingBBox,
  hashIntMix,
  hashText,
  longestEdgeAngle,
  pointInRing,
  seedToInt,
  signedRingAreaScreenYDown,
} from './ringMath';

export interface DockedSailboat {
  id: string;
  position: Vec2;
  angle: number;
  length: number;
  beam: number;
  hasSail: boolean;
  sailFlip: 1 | -1;
}

/**
 * Computes deterministic, non-overlapping small docked sailboats moored alongside
 * piers inside `harbor` / `river` / `canal` water polygons. Shared 1:1 between Canvas & SVG.
 */
export function computeDockedSailboats(
  waterFeatures: readonly StreetWaterFeature[],
  metersPerUnit?: number,
): DockedSailboat[] {
  const unitScale =
    typeof metersPerUnit === 'number' && Number.isFinite(metersPerUnit) && metersPerUnit > 0
      ? Math.max(0.36, Math.min(1.35, 2.0 / metersPerUnit))
      : 1;
  const boats: DockedSailboat[] = [];
  for (let wi = 0; wi < waterFeatures.length; wi += 1) {
    const wf = waterFeatures[wi];
    if (
      (wf.kind !== 'harbor' && wf.kind !== 'river' && wf.kind !== 'canal') ||
      !wf.piers ||
      wf.piers.length === 0 ||
      wf.polygon.length < 3
    ) {
      continue;
    }

    const waterRing = cleanOpenRing(wf.polygon);
    if (waterRing.length < 3) continue;

    for (let pi = 0; pi < wf.piers.length; pi += 1) {
      const pier = cleanOpenRing(wf.piers[pi]);
      if (pier.length < 3) continue;

      const [pcx, pcy] = computeAreaCentroid(pier);
      const angle = longestEdgeAngle(pier);
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);

      let minU = Infinity;
      let maxU = -Infinity;
      let minV = Infinity;
      let maxV = -Infinity;
      for (let k = 0; k < pier.length; k += 1) {
        const dx = pier[k][0] - pcx;
        const dy = pier[k][1] - pcy;
        const u = dx * cosA + dy * sinA;
        const v = -dx * sinA + dy * cosA;
        if (u < minU) minU = u;
        if (u > maxU) maxU = u;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }

      const pierLen = maxU - minU;
      const pierW = maxV - minV;
      if (pierLen < 14 * unitScale) continue;

      const h = hashText(`${wf.id}_pier_${pi}`);
      const desiredCount = pierLen >= 42 * unitScale ? 2 : 1;
      const nx = -sinA;
      const ny = cosA;
      const sideOffset = pierW * 0.5 + 6.2 * unitScale;

      for (let bi = 0; bi < desiredCount; bi += 1) {
        const sideSign = ((h >> bi) & 1) === 0 ? 1 : -1;
        const alongFrac = desiredCount === 2 ? (bi === 0 ? -0.22 : 0.24) : 0.08;
        const alongShift = pierLen * alongFrac;

        const bh = hashText(`${wf.id}_boat_${pi}_${bi}`);
        const yawJitter = (((bh & 31) / 31) - 0.5) * 0.24;
        const length = (11.5 + ((bh >> 5) & 7) * 0.55) * unitScale;
        const beam = (4.6 + ((bh >> 8) & 3) * 0.45) * unitScale;
        const hasSail = ((bh >> 10) % 10) < 7;
        const sailFlip: 1 | -1 = ((bh >> 14) & 1) === 0 ? 1 : -1;
        const boatAngle = angle + yawJitter;
        const bCos = Math.cos(boatAngle);
        const bSin = Math.sin(boatAngle);
        const bNx = -bSin;
        const bNy = bCos;
        const hullClearL = length * 0.62 + 1.8 * unitScale;
        const hullClearW = beam * 0.68 + 1.6 * unitScale;

        const boatFitsInWater = (pt: Vec2): boolean => {
          if (!pointInRing(pt, waterRing)) return false;
          // Verify bow, stern, port, starboard + shore margin stay strictly inside open water
          const probes: Vec2[] = [
            [pt[0] + bCos * hullClearL, pt[1] + bSin * hullClearL],
            [pt[0] - bCos * hullClearL, pt[1] - bSin * hullClearL],
            [pt[0] + bNx * hullClearW, pt[1] + bNy * hullClearW],
            [pt[0] - bNx * hullClearW, pt[1] - bNy * hullClearW],
            [pt[0] + bCos * (hullClearL * 0.65) + bNx * (hullClearW * 0.7), pt[1] + bSin * (hullClearL * 0.65) + bNy * (hullClearW * 0.7)],
            [pt[0] - bCos * (hullClearL * 0.65) - bNx * (hullClearW * 0.7), pt[1] - bSin * (hullClearL * 0.65) - bNy * (hullClearW * 0.7)],
          ];
          for (let k = 0; k < probes.length; k += 1) {
            if (!pointInRing(probes[k], waterRing)) return false;
            for (let op = 0; op < wf.piers!.length; op += 1) {
              if (pointInRing(probes[k], wf.piers![op])) return false;
            }
          }
          return true;
        };

        // Try preferred side (and subtle outward waterward nudge if pier sits close to bank)
        let chosenPos: Vec2 | null = null;
        const waterNudges = [0, 3.2 * unitScale, -3.2 * unitScale, 6.0 * unitScale];
        for (const trySide of [sideSign, -sideSign]) {
          for (const alongDelta of waterNudges) {
            const cand: Vec2 = [
              pcx + cosA * (alongShift + alongDelta) + nx * (sideOffset + 1.2 * unitScale) * trySide,
              pcy + sinA * (alongShift + alongDelta) + ny * (sideOffset + 1.2 * unitScale) * trySide,
            ];
            if (!boatFitsInWater(cand)) continue;
            const tooClose = boats.some(
              (b) =>
                Math.hypot(b.position[0] - cand[0], b.position[1] - cand[1]) < 15.5 * unitScale,
            );
            if (tooClose) continue;
            chosenPos = cand;
            break;
          }
          if (chosenPos) break;
        }
        if (!chosenPos) continue;

        boats.push({
          id: `${wf.id}_b_${pi}_${bi}`,
          position: chosenPos,
          angle: boatAngle,
          length,
          beam,
          hasSail,
          sailFlip,
        });
      }
    }
  }
  return boats;
}

export interface BridgeDrawDimensions {
  halfLen: number;
  halfW: number;
  wingOut: number;
  wingDrop: number;
}

/**
 * Computes disciplined narrow stone-arch bridge dimensions from `bridge.width` and
 * optional `bridge.length`, falling back conservatively for legacy saves omitting `length`.
 * Shared 1:1 between Canvas 2D (`drawStreetLayout.ts`) and True-Vector SVG (`exportSvg.ts`).
 */
export function computeBridgeDimensions(
  bridge: NonNullable<StreetWaterFeature['bridges']>[number],
  unitScale = 1,
): BridgeDrawDimensions {
  const safeScale = Number.isFinite(unitScale) && unitScale > 0 ? unitScale : 1;
  const bw = Math.max(1.2, Number.isFinite(bridge.width) ? bridge.width : 4 * safeScale);
  const explicitLen =
    typeof bridge.length === 'number' && Number.isFinite(bridge.length) && bridge.length > 0
      ? bridge.length
      : null;
  const rawHalfLen =
    explicitLen !== null
      ? explicitLen * 0.5
      : Math.max(9.5 * safeScale, Math.min(24 * safeScale, bw * 1.15));
  const halfLen = Math.max(Math.max(4.5 * safeScale, bw * 0.72), rawHalfLen);
  const isMainRiver = halfLen >= 8.0;
  // Main-river bridges read as substantial stone-arch spans (~1.3x wider deck + flared bridgehead plazas)
  const halfW = isMainRiver ? Math.max(bw * 0.72, 2.95) : bw * 0.56;
  return {
    halfLen,
    halfW,
    wingOut: isMainRiver
      ? Math.max(1.8, Math.min(4.6 * Math.max(0.68, safeScale), halfW * 0.9))
      : Math.max(0.65, Math.min(2.4 * safeScale, bw * 0.26)),
    wingDrop: isMainRiver
      ? Math.max(0.95, Math.min(2.5 * Math.max(0.68, safeScale), halfW * 0.48))
      : Math.max(0.36, Math.min(1.1 * safeScale, bw * 0.14)),
  };
}

export interface BridgeCutwaterPier {
  /** Local station along bridge span (`x` in `[-halfLen, halfLen]`). */
  stationX: number;
  /** Upstream triangular cutwater starling polygon in bridge-local coordinates. */
  upstreamPoly: Vec2[];
  /** Downstream triangular cutwater starling polygon in bridge-local coordinates. */
  downstreamPoly: Vec2[];
  /** Pier masonry shaft polygon spanning beneath the deck in bridge-local coordinates. */
  shaftPoly: Vec2[];
  /** Upstream water-dividing V-wake line segments in bridge-local coordinates. */
  wakeLines: Array<[Vec2, Vec2]>;
  /** World-space center of this cutwater pier. */
  worldCenter: Vec2;
}

/**
 * Deterministic Stone Arch Cutwater Pier solver (`分水桥墩`) shared 1:1 between Canvas 2D,
 * True-Vector SVG, and verification suites. Produces prominent upstream/downstream pointed triangular
 * starling piers + water V-wakes for every river/canal bridge spanning open water.
 */
export function computeBridgeCutwaterPiers(
  bridge: NonNullable<StreetWaterFeature['bridges']>[number],
  unitScale = 1,
): BridgeCutwaterPier[] {
  const safeScale = Number.isFinite(unitScale) && unitScale > 0 ? unitScale : 1;
  const dims = computeBridgeDimensions(bridge, safeScale);
  const fullSpan = dims.halfLen * 2;
  // Every bridge spanning a river/canal (`>= 7u` / `>= 18m`) receives >= 1 masonry cutwater pier
  if (fullSpan < 7.0) return [];

  const isMainRiver = fullSpan >= 16.0;
  const pierCount =
    fullSpan >= 68 ? 4 : fullSpan >= 40 ? 3 : fullSpan >= 18 ? 2 : 1;
  const usableHalf = dims.halfLen * 0.72;
  const effScale = Math.max(isMainRiver ? 0.76 : 0.55, safeScale);
  const pierHalfT = Math.max(
    isMainRiver ? 1.25 : 0.78,
    Math.min(3.5 * effScale, fullSpan * 0.078, dims.halfW * 0.78),
  );
  const cutNose = Math.max(
    isMainRiver ? 3.1 : 1.75,
    Math.min(dims.halfW * 1.55, 6.0 * effScale),
  );
  const shoulderY = dims.halfW + Math.max(0.35, cutNose * 0.25);
  const tipY = dims.halfW + cutNose;
  const wakeLen = Math.max(2.6, cutNose * 1.28);
  const wakeSpread = pierHalfT * 1.68;

  const [bx, by] = bridge.position;
  const cosA = Math.cos(bridge.angle);
  const sinA = Math.sin(bridge.angle);
  const out: BridgeCutwaterPier[] = [];

  for (let i = 0; i < pierCount; i += 1) {
    const frac = pierCount === 1 ? 0 : -1 + (2 * (i + 1)) / (pierCount + 1);
    const sx = frac * usableHalf;
    const upstreamPoly: Vec2[] = [
      [sx - pierHalfT, -dims.halfW],
      [sx - pierHalfT, -shoulderY],
      [sx, -tipY],
      [sx + pierHalfT, -shoulderY],
      [sx + pierHalfT, -dims.halfW],
    ];
    const downstreamPoly: Vec2[] = [
      [sx - pierHalfT, dims.halfW],
      [sx - pierHalfT, shoulderY],
      [sx, tipY],
      [sx + pierHalfT, shoulderY],
      [sx + pierHalfT, dims.halfW],
    ];
    const shaftPoly: Vec2[] = [
      [sx - pierHalfT, -shoulderY],
      [sx, -tipY],
      [sx + pierHalfT, -shoulderY],
      [sx + pierHalfT, shoulderY],
      [sx, tipY],
      [sx - pierHalfT, shoulderY],
    ];
    const wakeLines: Array<[Vec2, Vec2]> = [
      [[sx, -tipY - 0.35], [sx - wakeSpread, -tipY - wakeLen]],
      [[sx, -tipY - 0.35], [sx + wakeSpread, -tipY - wakeLen]],
    ];
    out.push({
      stationX: sx,
      upstreamPoly,
      downstreamPoly,
      shaftPoly,
      wakeLines,
      worldCenter: [bx + cosA * sx, by + sinA * sx],
    });
  }

  return out;
}

/**
 * Generates a deterministic Mike Schley / Watabou hand-drawn multi-lobe scalloped tree canopy
 * silhouette polygon (5–7 organic billowing foliage lobes with pinched inward cusps — ZERO rigid
 * triangles and ZERO uniform green-pea circles!). Shared 1:1 between Canvas 2D and SVG.
 */
export function computeTreeCanopySilhouette(
  cx: number,
  cy: number,
  radius: number,
  seed: string | number,
): Vec2[] {
  const r = Math.max(0.55, Number.isFinite(radius) ? radius : 3);
  const h = typeof seed === 'number' ? hashIntMix(seed | 0, Math.round(cx * 2), Math.round(cy * 2)) : hashText(`${seed}_${Math.round(cx * 2)}_${Math.round(cy * 2)}`);
  // Crisp compact multi-lobe scalloped cloud silhouette: 5–6 lobes (10–12 pts) for trees,
  // 3–4 lobes (6–8 pts) for tiny hedgerow tufts — organic billowing contour with 2.4x faster Canvas/SVG!
  const lobes = r < 2.2 ? 3 + (h & 1) : 5 + (h & 1);
  const baseAng = (((h >>> 3) % 360) * Math.PI) / 180;
  const totalPts = lobes * 2;
  const pts: Vec2[] = new Array(totalPts);
  const stepAng = Math.PI / lobes;

  for (let li = 0; li < lobes; li += 1) {
    const lh = hashIntMix(h, li + 1, 71);
    const cuspR = r * (0.72 + ((lh & 15) / 15) * 0.12);
    const peakR = r * (0.94 + (((lh >>> 4) & 31) / 31) * 0.24);
    const aCusp = baseAng + li * 2 * stepAng;
    const aPeak = aCusp + stepAng;
    pts[li * 2] = [cx + Math.cos(aCusp) * cuspR, cy + Math.sin(aCusp) * cuspR];
    pts[li * 2 + 1] = [cx + Math.cos(aPeak) * peakR, cy + Math.sin(aPeak) * peakR];
  }
  return pts;
}

export interface FarmsteadStructure {
  polygon: Vec2[];
  ridgeAngle: number;
  isMainHouse: boolean;
}

/**
 * Deterministically places an occasional small thatched farmhouse (+ tiny companion barn)
 * strictly inside ~22% of larger outer farmland strip parcels (0 boundary overhang).
 * Shared 1:1 between Canvas 2D and SVG.
 */
export function computeFarmsteadBuildings(
  farmPoly: readonly Vec2[],
  blockId: string,
  unitScale = 1,
): FarmsteadStructure[] {
  const ring = cleanOpenRing(farmPoly);
  if (ring.length < 3) return [];
  const h = hashText(`farmstead_${blockId}`);
  if ((h % 100) >= 24) return [];

  const safeScale = Math.max(0.35, Math.min(1.2, unitScale));
  const area = Math.abs(signedRingAreaScreenYDown(ring));
  if (area < 340 * safeScale * safeScale) return [];

  const [cx, cy] = computeAreaCentroid(ring);
  const ang = longestEdgeAngle(ring);
  const cs = Math.cos(ang);
  const sn = Math.sin(ang);
  const nx = -sn;
  const ny = cs;

  // Bias farmstead gently toward an off-center roadside corner rather than dead center of the field
  const [minX, minY, maxX, maxY] = computeRingBBox(ring);
  const span = Math.min(maxX - minX, maxY - minY);
  const shiftU = (((h >> 4) & 7) / 7 - 0.5) * span * 0.34;
  const shiftV = (((h >> 8) & 7) / 7 - 0.5) * span * 0.28;
  const hx = cx + cs * shiftU + nx * shiftV;
  const hy = cy + sn * shiftU + ny * shiftV;

  const makeBox = (bx: number, by: number, hw: number, hd: number, a: number): Vec2[] | null => {
    const c = Math.cos(a);
    const s = Math.sin(a);
    const wx = c * hw;
    const wy = s * hw;
    const dx = -s * hd;
    const dy = c * hd;
    const pad = 1.15;
    const checkCorners: Vec2[] = [
      [bx - wx * pad - dx * pad, by - wy * pad - dy * pad],
      [bx + wx * pad - dx * pad, by + wy * pad - dy * pad],
      [bx + wx * pad + dx * pad, by + wy * pad + dy * pad],
      [bx - wx * pad + dx * pad, by - wy * pad + dy * pad],
    ];
    for (let k = 0; k < 4; k += 1) {
      if (!pointInRing(checkCorners[k], ring)) return null;
    }
    return [
      [bx - wx - dx, by - wy - dy],
      [bx + wx - dx, by + wy - dy],
      [bx + wx + dx, by + wy + dy],
      [bx - wx + dx, by - wy + dy],
    ];
  };

  const out: FarmsteadStructure[] = [];
  const houseHW = (3.0 + ((h >> 12) & 3) * 0.4) * safeScale;
  const houseHD = (1.9 + ((h >> 14) & 3) * 0.25) * safeScale;
  const mainPoly = makeBox(hx, hy, houseHW, houseHD, ang);
  if (!mainPoly) return [];
  out.push({ polygon: mainPoly, ridgeAngle: ang, isMainHouse: true });

  // Companion perpendicular timber barn on ~65% of farmsteads
  if (((h >> 16) & 3) !== 0) {
    const sideSign = ((h >> 18) & 1) === 0 ? 1 : -1;
    const barnHW = houseHW * 0.72;
    const barnHD = houseHD * 0.76;
    const bx = hx + cs * (houseHW + barnHD + 1.4 * safeScale) * sideSign;
    const by = hy + sn * (houseHW + barnHD + 1.4 * safeScale) * sideSign + ny * (houseHD * 0.5);
    const barnPoly = makeBox(bx, by, barnHW, barnHD, ang + Math.PI * 0.5);
    if (barnPoly) {
      out.push({ polygon: barnPoly, ridgeAngle: ang + Math.PI * 0.5, isMainHouse: false });
    }
  }
  return out;
}

export interface TreeCanopyLobe {
  dx: number;
  dy: number;
  r: number;
  tone: 'dark' | 'mid' | 'light';
}

/**
 * Computes deterministic organic multi-lobe canopy geometry (2–4 softly overlapping lobes
 * plus SE ground shadow offset & NW sunlit highlight) shared 1:1 between Canvas 2D and SVG.
 */
export function computeTreeCanopyLobes(
  tx: number,
  ty: number,
  radius: number,
  index: number,
  kind: 'park' | 'avenue' | 'grove',
): {
  lobes: TreeCanopyLobe[];
  shadowDx: number;
  shadowDy: number;
  highlightDx: number;
  highlightDy: number;
  highlightR: number;
} {
  const r = Math.max(0.55, Number.isFinite(radius) ? radius : 3);
  const h = hashText(`${Math.round(tx * 2)}_${Math.round(ty * 2)}_${index}`);
  const baseAng = ((h % 360) * Math.PI) / 180;

  if (kind === 'avenue') {
    const off = r * 0.26;
    return {
      lobes: [
        { dx: r * 0.18, dy: r * 0.2, r: r * 0.84, tone: 'dark' },
        {
          dx: -Math.cos(baseAng) * off * 0.4,
          dy: -Math.sin(baseAng) * off * 0.4,
          r: r * 0.9,
          tone: 'mid',
        },
      ],
      shadowDx: r * 0.28,
      shadowDy: r * 0.34,
      highlightDx: -r * 0.22,
      highlightDy: -r * 0.22,
      highlightR: r * 0.42,
    };
  }

  const lobeCount = 3 + (h % 2); // 3 or 4 organic clustered lobes
  const lobes: TreeCanopyLobe[] = [];
  for (let li = 0; li < lobeCount; li += 1) {
    const jitter = ((((h >> (li * 4)) & 15) / 15) - 0.5) * 0.45;
    const ang = baseAng + (li * Math.PI * 2) / lobeCount + jitter;
    const dist = r * (0.24 + (((h >> (li * 3 + 2)) & 7) / 7) * 0.18);
    const lr = r * (0.58 + (((h >> (li * 2 + 5)) & 7) / 7) * 0.24);
    const dx = Math.cos(ang) * dist;
    const dy = Math.sin(ang) * dist;
    const seBias = dx + dy;
    const tone: 'dark' | 'mid' | 'light' =
      seBias > r * 0.14 ? 'dark' : seBias < -r * 0.14 ? 'light' : 'mid';
    lobes.push({ dx, dy, r: lr, tone });
  }
  // Center anchor lobe keeps silhouettes cohesive
  lobes.push({ dx: 0, dy: 0, r: r * 0.72, tone: 'mid' });

  return {
    lobes,
    shadowDx: r * 0.34,
    shadowDy: r * 0.4,
    highlightDx: -r * 0.25,
    highlightDy: -r * 0.25,
    highlightR: r * 0.46,
  };
}

/* -------------------------------------------------------------------------- */
/* Monumental Bridges / Viaducts / Grand Avenues Geometry & Hit-Testing       */
/* -------------------------------------------------------------------------- */

export const MONUMENTAL_STREET_SELECTION_PREFIX = 'wms-street:';

export function isMonumentalStreet(
  seg: Pick<StreetSegment, 'style'> | null | undefined,
): boolean {
  if (!seg) return false;
  return (
    seg.style === 'monumental_bridge' ||
    seg.style === 'viaduct' ||
    seg.style === 'grand_avenue'
  );
}

/**
 * Returns true only for genuinely elevated spans (`elevated === true`, `monumental_bridge`,
 * or `viaduct`) that must draw above rivers, roofs, and walls. Ground-level `grand_avenue`
 * stays on the normal road tier beneath roofs and bridges while remaining clickable/inspectable.
 */
export function isElevatedMonumentalStreet(
  seg: Pick<StreetSegment, 'style' | 'elevated'> | null | undefined,
): boolean {
  if (!seg) return false;
  return Boolean(
    seg.elevated === true ||
      seg.style === 'monumental_bridge' ||
      seg.style === 'viaduct',
  );
}

export interface MonumentalPierStation {
  point: Vec2;
  normal: Vec2;
  tangent: Vec2;
  isMidOverlook: boolean;
}

export interface MonumentalBridgeGeometry {
  midpoint: Vec2;
  tangent: Vec2;
  normal: Vec2;
  angleRad: number;
  overlookRadius: number;
  halfWidth: number;
  piers: MonumentalPierStation[];
  totalLength: number;
}

function polylineLength(pts: readonly Vec2[]): number {
  let len = 0;
  for (let i = 1; i < pts.length; i += 1) {
    len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  return len;
}

function samplePointAndTangent(
  pts: readonly Vec2[],
  dist: number,
): { point: Vec2; tangent: Vec2; normal: Vec2 } {
  if (pts.length === 0) {
    return { point: [0, 0], tangent: [1, 0], normal: [0, 1] };
  }
  if (pts.length === 1) {
    return { point: [pts[0][0], pts[0][1]], tangent: [1, 0], normal: [0, 1] };
  }
  let acc = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLen = Math.hypot(dx, dy);
    if (segLen < 1e-6) continue;
    if (acc + segLen >= dist || i === pts.length - 1) {
      const t = Math.max(0, Math.min(1, (dist - acc) / segLen));
      const tx = dx / segLen;
      const ty = dy / segLen;
      return {
        point: [a[0] + dx * t, a[1] + dy * t],
        tangent: [tx, ty],
        normal: [-ty, tx],
      };
    }
    acc += segLen;
  }
  const last = pts[pts.length - 1];
  const prev = pts[pts.length - 2];
  const ddx = last[0] - prev[0];
  const ddy = last[1] - prev[1];
  const l = Math.max(1e-6, Math.hypot(ddx, ddy));
  return {
    point: [last[0], last[1]],
    tangent: [ddx / l, ddy / l],
    normal: [-ddy / l, ddx / l],
  };
}

/**
 * Computes shared Canvas/SVG geometry for monumental bridges, viaducts, and grand
 * avenues: symmetric mid-span semicircular overlook balconies plus rhythmic bridge
 * pier/baluster stations spaced cleanly along the smoothed centerline.
 */
export function computeMonumentalBridgeGeometry(
  smoothedPoints: readonly Vec2[],
  width: number,
  unitScale = 1,
): MonumentalBridgeGeometry {
  const totalLength = polylineLength(smoothedPoints);
  const halfWidth = Math.max(2.6, width * 0.5);
  const midSample = samplePointAndTangent(smoothedPoints, totalLength * 0.5);
  const overlookRadius = Math.max(halfWidth * 0.56, Math.min(halfWidth * 1.15, 7.5 * unitScale + halfWidth * 0.45));
  const pierSpacing = Math.max(halfWidth * 1.9, Math.min(34, Math.max(14, totalLength / 7)));
  const piers: MonumentalPierStation[] = [];

  if (totalLength >= pierSpacing * 1.4) {
    for (let s = pierSpacing * 0.7; s < totalLength - pierSpacing * 0.45; s += pierSpacing) {
      const sample = samplePointAndTangent(smoothedPoints, s);
      const isMidOverlook = Math.abs(s - totalLength * 0.5) < pierSpacing * 0.48;
      piers.push({
        point: sample.point,
        normal: sample.normal,
        tangent: sample.tangent,
        isMidOverlook,
      });
    }
  }

  return {
    midpoint: midSample.point,
    tangent: midSample.tangent,
    normal: midSample.normal,
    angleRad: Math.atan2(midSample.tangent[1], midSample.tangent[0]),
    overlookRadius,
    halfWidth,
    piers,
    totalLength,
  };
}

function pointToSegmentDist(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-8) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  return Math.hypot(p[0] - (a[0] + dx * t), p[1] - (a[1] + dy * t));
}

/**
 * Pure headless hit-test helper for elevated monumental bridges, viaducts, and
 * grand avenues inside a `StreetLayoutScene`. Prioritizes elevated spans first
 * and returns the closest matching `StreetSegment` within `max(tolerance, width * 0.65)`.
 */
export function hitTestMonumentalStreet(
  layout: StreetLayoutScene | undefined | null,
  worldPoint: Vec2,
  tolerance = 8,
): StreetSegment | null {
  if (!layout || !Array.isArray(layout.streets) || layout.streets.length === 0) {
    return null;
  }
  const safeTol = Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : 8;
  let bestSeg: StreetSegment | null = null;
  let bestDist = Infinity;
  let bestElevated = false;

  for (let i = 0; i < layout.streets.length; i += 1) {
    const seg = layout.streets[i];
    if (!isMonumentalStreet(seg) || seg.points.length < 2) continue;
    const hitRadius = Math.max(safeTol, (Number.isFinite(seg.width) ? seg.width : 8) * 0.65);

    let minDist = Infinity;
    for (let k = 1; k < seg.points.length; k += 1) {
      const d = pointToSegmentDist(worldPoint, seg.points[k - 1], seg.points[k]);
      if (d < minDist) minDist = d;
    }
    if (minDist > hitRadius) continue;

    const isElev = Boolean(seg.elevated || seg.style === 'monumental_bridge' || seg.style === 'viaduct');
    if (
      !bestSeg ||
      (isElev && !bestElevated) ||
      (isElev === bestElevated && minDist < bestDist)
    ) {
      bestSeg = seg;
      bestDist = minDist;
      bestElevated = isElev;
    }
  }

  return bestSeg;
}

/**
 * Generates deterministic copperplate curved ripple wavelets running inside rivers,
 * canals, harbors, and bays (pure TS, strictly inside `wf.polygon`, nonzero winding only).
 * Shared 1:1 between Canvas 2D and True-Vector SVG export.
 */
export function computeWaterRippleSegments(
  wf: StreetWaterFeature,
  unitScale = 1,
): Vec2[][] {
  if (wf.polygon.length < 3) return [];
  const safeScale = Math.max(0.34, Math.min(1.35, unitScale));
  const ring = cleanOpenRing(wf.polygon);
  if (ring.length < 3) return [];
  const [minX, minY, maxX, maxY] = computeRingBBox(ring);
  const w = maxX - minX;
  const h = maxY - minY;
  if (w < 6 || h < 6) return [];

  const waves: Vec2[][] = [];
  const s = seedToInt(wf.id);

  // Determine dominant flow angle from centerline when available; bays/harbors use gentle horizontal etchings
  let flowAngle = 0;
  if ((wf.kind === 'river' || wf.kind === 'canal') && wf.centerline && wf.centerline.length >= 2) {
    const p0 = wf.centerline[0];
    const p1 = wf.centerline[wf.centerline.length - 1];
    if (Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) > 10) {
      flowAngle = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]);
    }
  } else if (wf.kind === 'harbor') {
    flowAngle = 0.04;
  }

  const [cx, cy] = computeAreaCentroid(ring);
  const cosA = Math.cos(flowAngle);
  const sinA = Math.sin(flowAngle);

  // Transform ring bounding box into flow-aligned frame
  let lMinX = Infinity;
  let lMaxX = -Infinity;
  let lMinY = Infinity;
  let lMaxY = -Infinity;
  for (let i = 0; i < ring.length; i += 1) {
    const dx = ring[i][0] - cx;
    const dy = ring[i][1] - cy;
    const lx = dx * cosA + dy * sinA;
    const ly = -dx * sinA + dy * cosA;
    if (lx < lMinX) lMinX = lx;
    if (lx > lMaxX) lMaxX = lx;
    if (ly < lMinY) lMinY = ly;
    if (ly > lMaxY) lMaxY = ly;
  }

  const isBay = wf.kind === 'harbor' || wf.kind === 'pond';
  const rowStep = Math.max(4.5, (isBay ? 13.5 : 8.2) * Math.max(0.68, safeScale));
  const waveBaseLen = Math.max(12, (isBay ? 34 : 26) * Math.max(0.7, safeScale));
  const waveAmp = Math.max(0.55, 1.35 * Math.max(0.65, safeScale));
  const maxWaves = isBay ? 150 : 180;
  const effRowStep = Math.max(rowStep, (lMaxY - lMinY) / (isBay ? 28 : 22));

  let rowIdx = 0;
  for (let ly = lMinY + effRowStep * 0.6; ly < lMaxY - effRowStep * 0.4; ly += effRowStep) {
    rowIdx += 1;
    const rowShift = ((hashIntMix(s, rowIdx, 7) % 100) / 100) * waveBaseLen;
    let lx = lMinX + rowShift * 0.55;
    let colIdx = 0;
    while (lx < lMaxX - waveBaseLen * 0.35 && waves.length < maxWaves) {
      colIdx += 1;
      const rHash = hashIntMix(s, rowIdx, colIdx);
      const skip = (rHash % 5) === 0;
      const segLen = waveBaseLen * (0.65 + ((rHash >> 4) & 7) * 0.11);
      if (!skip) {
        const samples = 5;
        const pts: Vec2[] = [];
        let allInside = true;
        const phase = ((rHash >> 8) & 15) * 0.42;
        for (let k = 0; k < samples; k += 1) {
          const t = k / (samples - 1);
          const u = lx + segLen * t;
          const v = ly + Math.sin(t * Math.PI * 2 + phase) * waveAmp;
          const wx = cx + u * cosA - v * sinA;
          const wy = cy + u * sinA + v * cosA;
          const pt: Vec2 = [wx, wy];
          if (!pointInRing(pt, ring)) {
            allInside = false;
            break;
          }
          if (wf.sandbars && wf.sandbars.length > 0) {
            let onSandbar = false;
            for (let si = 0; si < wf.sandbars.length; si += 1) {
              if (wf.sandbars[si].length >= 3 && pointInRing(pt, wf.sandbars[si])) {
                onSandbar = true;
                break;
              }
            }
            if (onSandbar) {
              allInside = false;
              break;
            }
          }
          pts.push(pt);
        }
        if (allInside && pts.length >= 3) {
          waves.push(pts);
        }
      }
      lx += segLen + waveBaseLen * (0.38 + ((rHash >> 12) & 7) * 0.12);
    }
    if (waves.length >= maxWaves) break;
  }

  return waves;
}

export interface OrchardTreeDot {
  pos: Vec2;
  r: number;
}

/**
 * Deterministically scatters organic Poisson-clustered woodland copses inside ~1/3
 * of outer farm parcels (ZERO military-parade rows or columns!).
 */
export function computeFarmOrchardTrees(
  polygon: readonly Vec2[],
  blockId: string,
  unitScale = 1,
): OrchardTreeDot[] {
  const ring = cleanOpenRing(polygon);
  if (ring.length < 3) return [];
  const h = hashText(blockId);
  if ((h % 3) !== 0) return [];

  const [minX, minY, maxX, maxY] = computeRingBBox(ring);
  const w = maxX - minX;
  const ht = maxY - minY;
  const safeScale = Math.max(0.45, Math.min(1.2, unitScale));
  if (w < 18 * safeScale || ht < 18 * safeScale) return [];

  const [cx, cy] = computeAreaCentroid(ring);
  const clusterCount = 1 + (h % 3); // 1–3 organic copses per chosen parcel
  const out: OrchardTreeDot[] = [];
  const baseR = Math.max(2.1, 3.2 * safeScale);

  for (let c = 0; c < clusterCount && out.length < 18; c += 1) {
    const ch = hashIntMix(h, c + 1, 31);
    // Anchor copse organically inside the parcel away from uniform grid lines
    const ang = ((ch & 1023) / 1023) * Math.PI * 2;
    const radFrac = 0.08 + (((ch >> 10) & 255) / 255) * 0.28;
    const anchorX = cx + Math.cos(ang) * w * radFrac;
    const anchorY = cy + Math.sin(ang) * ht * radFrac;
    if (!pointInRing([anchorX, anchorY], ring)) continue;

    const clusterSize = 3 + ((ch >> 18) % 5); // 3–7 varied overlapping crowns
    let placedInCluster = 0;
    for (let attempt = 0; attempt < clusterSize * 3 && placedInCluster < clusterSize && out.length < 18; attempt += 1) {
      const th = hashIntMix(ch, attempt + 1, 73);
      const tAng = ((th & 1023) / 1023) * Math.PI * 2;
      const spread = placedInCluster === 0 ? 0 : baseR * (0.95 + (((th >> 10) & 255) / 255) * 2.4);
      const wx = anchorX + Math.cos(tAng) * spread;
      const wy = anchorY + Math.sin(tAng) * spread;
      if (!pointInRing([wx, wy], ring)) continue;

      const r = baseR * (0.72 + (((th >> 18) & 63) / 63) * 0.68);
      // Soft Poisson spacing: allow organic canopy overlap without stacking concentric twins
      const minGap = r * 0.72;
      let tooClose = false;
      for (let k = 0; k < out.length; k += 1) {
        if (Math.hypot(out[k].pos[0] - wx, out[k].pos[1] - wy) < minGap) {
          tooClose = true;
          break;
        }
      }
      if (tooClose) continue;
      out.push({ pos: [wx, wy], r });
      placedInCluster += 1;
    }
  }
  return out;
}

/**
 * Computes delicate organic hedgerow copse washes hugging farm parcel boundaries
 * (varied clumped shrubs, never uniform bead rows).
 */
export function computeFarmHedgerowDots(
  polygon: readonly Vec2[],
  blockId: string,
  unitScale = 1,
): OrchardTreeDot[] {
  const ring = cleanOpenRing(polygon);
  if (ring.length < 3) return [];
  const h = hashText(blockId);
  const safeScale = Math.max(0.45, Math.min(1.2, unitScale));
  const out: OrchardTreeDot[] = [];

  for (let i = 0; i < ring.length && out.length < 22; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 16 * safeScale) continue;
    const edgeHash = hashIntMix(h, i + 3, 19);
    if ((edgeHash % 3) === 0) continue; // leave natural open field edges
    const clumps = Math.min(3, 1 + Math.floor(len / (42 * safeScale)));
    const nx = -dy / len;
    const ny = dx / len;
    for (let c = 0; c < clumps && out.length < 22; c += 1) {
      const ch = hashIntMix(edgeHash, c + 1, 53);
      const tBase = (c + 0.25 + (((ch & 255) / 255) * 0.5)) / clumps;
      const count = 2 + (ch % 3);
      for (let k = 0; k < count && out.length < 22; k += 1) {
        const kh = hashIntMix(ch, k + 1, 97);
        const dt = (((kh & 63) / 63) - 0.5) * Math.min(0.18, (8 * safeScale) / len);
        const t = Math.max(0.06, Math.min(0.94, tBase + dt));
        const offN = ((((kh >> 6) & 31) / 31) - 0.5) * 2.4 * safeScale;
        const r = Math.max(1.1, (1.35 + (((kh >> 12) & 15) / 15) * 1.15) * safeScale);
        out.push({
          pos: [a[0] + dx * t + nx * offN, a[1] + dy * t + ny * offN],
          r,
        });
      }
    }
  }
  return out;
}

/**
 * Generates deterministic copperplate stipple dots inside a river `sandbar` shoal polygon
 * (organic non-grid scattering, strictly inside `sandbarRing`). Shared 1:1 Canvas <-> SVG.
 */
export function computeSandbarStipples(
  sandbarRing: readonly Vec2[],
  seed: string,
  unitScale = 1,
): OrchardTreeDot[] {
  const ring = cleanOpenRing(sandbarRing);
  if (ring.length < 3) return [];
  const [minX, minY, maxX, maxY] = computeRingBBox(ring);
  const w = maxX - minX;
  const ht = maxY - minY;
  if (w < 2.5 || ht < 2.5) return [];

  const safeScale = Math.max(0.35, Math.min(1.2, unitScale));
  const area = Math.abs(signedRingAreaScreenYDown(ring));
  const target = Math.max(8, Math.min(44, Math.round(area / Math.max(6, 20 * safeScale * safeScale))));
  const s = seedToInt(seed);
  const out: OrchardTreeDot[] = [];
  const minDist = Math.max(1.1, 2.2 * safeScale);

  for (let attempt = 0; attempt < target * 4 && out.length < target; attempt += 1) {
    const h1 = hashIntMix(s, attempt + 1, 13);
    const h2 = hashIntMix(s, attempt + 1, 29);
    const px = minX + ((h1 & 65535) / 65535) * w;
    const py = minY + ((h2 & 65535) / 65535) * ht;
    if (!pointInRing([px, py], ring)) continue;
    let tooClose = false;
    for (let k = 0; k < out.length; k += 1) {
      if (Math.hypot(out[k].pos[0] - px, out[k].pos[1] - py) < minDist) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;
    const r = Math.max(0.32, (0.48 + (((h1 >> 16) & 7) / 7) * 0.42) * safeScale);
    out.push({ pos: [px, py], r });
  }
  return out;
}

/**
 * Splits each water polygon's closed boundary ring into pure **land shoreline polylines**
 * by stripping edge segments that pass inside any OTHER water body (e.g. N-S branch canals
 * intersecting an E-W Grand Canal). Eliminates cross-water bank outlines & embankment seams!
 */
export function extractWaterLandShorelines(
  waterPolys: readonly (readonly Vec2[])[],
): Vec2[][][] {
  const count = waterPolys.length;
  if (count === 0) return [];
  const cleaned = waterPolys.map((p) => cleanOpenRing(p));
  const bboxes = cleaned.map((r) => (r.length >= 3 ? computeRingBBox(r) : null));
  const result: Vec2[][][] = new Array(count);

  const isInsideOtherWater = (pt: Vec2, selfIdx: number): boolean => {
    for (let j = 0; j < count; j += 1) {
      if (j === selfIdx) continue;
      const bb = bboxes[j];
      if (!bb) continue;
      if (pt[0] < bb[0] || pt[0] > bb[2] || pt[1] < bb[1] || pt[1] > bb[3]) continue;
      if (pointInRing(pt, cleaned[j])) return true;
    }
    return false;
  };

  for (let i = 0; i < count; i += 1) {
    const ring = cleaned[i];
    if (ring.length < 3) {
      result[i] = [];
      continue;
    }
    if (count === 1) {
      result[i] = [[...ring, ring[0]]];
      continue;
    }

    const lines: Vec2[][] = [];
    let cur: Vec2[] = [];
    const flush = (): void => {
      if (cur.length >= 2) lines.push(cur);
      cur = [];
    };

    const n = ring.length;
    for (let e = 0; e < n; e += 1) {
      const a = ring[e];
      const b = ring[(e + 1) % n];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 1e-4) continue;
      const steps = Math.max(1, Math.min(10, Math.ceil(len / 4.5)));
      for (let s = 0; s < steps; s += 1) {
        const t0 = s / steps;
        const t1 = (s + 1) / steps;
        const p0: Vec2 = [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0];
        const p1: Vec2 = [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
        const mid: Vec2 = [(p0[0] + p1[0]) * 0.5, (p0[1] + p1[1]) * 0.5];
        if (isInsideOtherWater(mid, i)) {
          flush();
        } else if (cur.length === 0) {
          cur.push(p0, p1);
        } else {
          cur.push(p1);
        }
      }
    }
    flush();

    // Merge wrap-around polyline if start and end touch seamlessly on land
    if (lines.length >= 2) {
      const first = lines[0];
      const last = lines[lines.length - 1];
      const ep = last[last.length - 1];
      const sp = first[0];
      if (Math.hypot(ep[0] - sp[0], ep[1] - sp[1]) <= 0.35) {
        lines[0] = [...last.slice(0, -1), ...first];
        lines.pop();
      }
    }

    result[i] = lines;
  }

  return result;
}

export interface QuayMasonryDetails {
  /** Stepped stone coping outer edge polylines offset onto land behind the water edge. */
  copingOuterEdges: Vec2[][];
  /** Crisp perpendicular ashlar stone block mortar joints along the quay coping ledge. */
  copingJoints: Array<[Vec2, Vec2]>;
  /** Rhythmic stone mooring bollards lining the quay edge at LOD 3. */
  bollards: Vec2[];
}

/**
 * Generates dressed-stone quay coping kerb ledges, perpendicular ashlar masonry joints,
 * and rhythmic mooring bollards strictly along jittered **land shoreline polylines**
 * (zero canal-crossing seams, zero stray unjittered off-bank ticks, zero 600-tick cutoff).
 */
export function computeQuayMasonryDetails(
  shorelines: readonly (readonly Vec2[])[],
  waterRing: readonly Vec2[],
  unitScale = 1,
): QuayMasonryDetails {
  const ring = cleanOpenRing(waterRing);
  if (ring.length < 3 || shorelines.length === 0) {
    return { copingOuterEdges: [], copingJoints: [], bollards: [] };
  }
  const safeScale = Math.max(0.35, Math.min(1.2, unitScale));
  const kerbInner = Math.max(0.35, 0.75 * safeScale);
  const kerbOuter = Math.max(1.8, 4.1 * safeScale);
  const blockSpacing = Math.max(2.4, 5.4 * safeScale);
  const bollardSpacing = Math.max(15, 34 * safeScale);
  const areaSign = signedRingAreaScreenYDown(ring) >= 0 ? 1 : -1;

  const copingOuterEdges: Vec2[][] = [];
  const copingJoints: Array<[Vec2, Vec2]> = [];
  const bollards: Vec2[] = [];

  for (let li = 0; li < shorelines.length; li += 1) {
    const line = shorelines[li];
    if (line.length < 2) continue;
    const outerPts: Vec2[] = [];
    let accumBlock = 0;
    let accumBollard = bollardSpacing * 0.45;

    for (let i = 0; i + 1 < line.length; i += 1) {
      const a = line[i];
      const b = line[i + 1];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len < 0.25) continue;
      // Outward normal pointing strictly away from water onto the stone quay
      let onx = (dy / len) * areaSign;
      let ony = (-dx / len) * areaSign;
      const midX = (a[0] + b[0]) * 0.5;
      const midY = (a[1] + b[1]) * 0.5;
      if (pointInRing([midX + onx * kerbOuter, midY + ony * kerbOuter], ring)) {
        onx = -onx;
        ony = -ony;
      }

      if (outerPts.length === 0) {
        outerPts.push([a[0] + onx * kerbOuter, a[1] + ony * kerbOuter]);
      }
      outerPts.push([b[0] + onx * kerbOuter, b[1] + ony * kerbOuter]);

      // Emit regular perpendicular ashlar stone joints along arc length
      let cursor = blockSpacing - accumBlock;
      while (cursor <= len) {
        const t = cursor / len;
        const px = a[0] + dx * t;
        const py = a[1] + dy * t;
        copingJoints.push([
          [px + onx * kerbInner, py + ony * kerbInner],
          [px + onx * kerbOuter, py + ony * kerbOuter],
        ]);
        cursor += blockSpacing;
      }
      accumBlock = (accumBlock + len) % blockSpacing;

      // Emit rhythmic stone mooring bollards centered on the coping ledge
      let bCursor = bollardSpacing - accumBollard;
      while (bCursor <= len) {
        const t = bCursor / len;
        const px = a[0] + dx * t;
        const py = a[1] + dy * t;
        const midOff = (kerbInner + kerbOuter) * 0.52;
        bollards.push([px + onx * midOff, py + ony * midOff]);
        bCursor += bollardSpacing;
      }
      accumBollard = (accumBollard + len) % bollardSpacing;
    }

    if (outerPts.length >= 2) {
      copingOuterEdges.push(outerPts);
    }
  }

  return { copingOuterEdges, copingJoints, bollards };
}

/**
 * Generates dressed-stone quay ashlar masonry joint ticks along river/canal embankments
 * for LOD 3 (`zoom >= 3.0`) street-level detail.
 */
export function computeQuayMasonryTicks(
  waterPoly: readonly Vec2[],
  unitScale = 1,
): Array<[Vec2, Vec2]> {
  const ring = cleanOpenRing(waterPoly);
  if (ring.length < 3) return [];
  const details = computeQuayMasonryDetails([[...ring, ring[0]]], ring, unitScale);
  return details.copingJoints;
}

/**
 * Deterministic bowed control point for one plowed furrow so every furrow reads as a
 * hand-engraved gentle curve (never a ruler-straight scan line). Shared Canvas 2D == SVG.
 */
export function computeFarmFurrowControl(
  p0: Vec2,
  p1: Vec2,
  blockIndex: number,
  furrowIndex: number,
  unitScale = 1,
): Vec2 {
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return [p0[0], p0[1]];
  const nx = -dy / len;
  const ny = dx / len;
  const blockSign = blockIndex % 2 === 0 ? 1 : -1;
  const wave = Math.sin((furrowIndex + blockIndex * 1.7) * 0.83);
  const bow = Math.min(len * 0.07, Math.max(0.6, 2.4 * Math.max(0.5, unitScale)));
  const amt = bow * blockSign * (0.55 + 0.45 * wave);
  return [(p0[0] + p1[0]) * 0.5 + nx * amt, (p0[1] + p1[1]) * 0.5 + ny * amt];
}
