/**
 * World Map Studio — Cartographic Settlement & Rural Street Layout Renderer
 *
 * Pure TypeScript, zero React / DOM dependencies (SVG path builder is 100% headless).
 * Renders structured city / port / rural village street plans (`scene.streetLayout`)
 * across all 4 built-in themes (`parchment-fantasy`, `modern-atlas`, `dark-tactical`,
 * `tracing-overlay`) with exact Canvas 2D <-> SVG visual parity:
 *   1. Clean urban vellum / pastoral meadow substrate (hiding rough world Voronoi clutter)
 *   2. Plowed agricultural parcels (`kind === 'farm'`) with boundary-aligned furrow lines
 *   3. Rivers, canals, harbors, ponds (`waterFeatures`) + wooden piers (`piers`)
 *   4. Functional district blocks (`plaza`, `core`, `commercial`, `residential`, `workshop`, `dock`, `park`)
 *   5. Building footprints (`buildings`) with SE drop shadows, heightTier 1/2/3 roofs & ridge detail
 *   6. Multi-hierarchy streets (`dirt_path` -> `alley` -> `street` -> `arterial` -> `rail`)
 *   7. Stone arch bridges (`waterFeatures[].bridges`) spanning cleanly above waterways
 *   8. Outer stone fortifications (`wall`, strictly omitted for `'rural_village'`) with bastions
 *      and cleanly carved gate openings + gatehouse arches (`gate` / `rail_gate` / `harbor_gate`)
 */

import type {
  BBox,
  StreetBlockKind,
  StreetBuildingFootprint,
  StreetLayoutScene,
  StreetSegment,
  StreetWallGate,
  StreetWaterFeature,
  ThemeTokens,
  Vec2,
} from '../schema';
import {
  offsetPolyline,
  sampleRouteAlongArc,
  smoothRoutePolyline,
} from './drawRoutes';

export interface StreetLayoutPalette {
  ground: string;
  outerMeadow: string;
  farmFills: readonly string[];
  farmFurrow: string;
  farmBorder: string;
  waterFill: string;
  waterShallow: string;
  waterStroke: string;
  waterCurrent: string;
  pierFill: string;
  pierStroke: string;
  pierPlank: string;
  bridgeDeck: string;
  bridgeParapet: string;
  bridgeShadow: string;
  blockFills: Record<StreetBlockKind, string>;
  blockStroke: string;
  parkTreeFill: string;
  parkTreeStroke: string;
  buildingShadow: string;
  buildingStroke: string;
  buildingRidge: string;
  roofByTier: Record<1 | 2 | 3, string>;
  roofWorkshop: string;
  roofDock: string;
  arterialCasing: string;
  arterialFill: string;
  streetCasing: string;
  streetFill: string;
  alleyCasing: string;
  alleyFill: string;
  dirtBed: string;
  dirtVerge: string;
  railBallast: string;
  railColor: string;
  railTieColor: string;
  wallShadow: string;
  wallOuter: string;
  wallCore: string;
  wallCrest: string;
  towerFill: string;
  towerStroke: string;
  gateFill: string;
  gateStroke: string;
  railGateAccent: string;
  harborGateAccent: string;
}

const SAFE_COLOR_RE =
  /^(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*[\d.,\s%]+\)|hsla?\(\s*[\d.,\s%deg]+\)|[a-zA-Z]{3,20})$/;

function safeColor(color: string | undefined, fallback: string): string {
  if (!color) return fallback;
  const trimmed = color.trim();
  return SAFE_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

function deterministicHash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Resolves a cohesive, high-legibility cartographic street/building palette
 * tailored to each of the 4 themes and the settlement style.
 */
export function getStreetLayoutPalette(
  theme: ThemeTokens,
  layout?: Pick<StreetLayoutScene, 'style' | 'groundTint'>,
): StreetLayoutPalette {
  const isRural = layout?.style === 'rural_village';

  if (theme.id === 'dark-tactical') {
    const defaultGround = isRural ? '#162126' : '#131c29';
    return {
      ground: defaultGround,
      outerMeadow: '#101822',
      farmFills: ['#1c2d29', '#1f322a', '#233126', '#192a2b'],
      farmFurrow: 'rgba(110, 231, 183, 0.2)',
      farmBorder: 'rgba(148, 163, 184, 0.28)',
      waterFill: '#0e2c48',
      waterShallow: '#163e63',
      waterStroke: '#38bdf8',
      waterCurrent: 'rgba(125, 211, 252, 0.34)',
      pierFill: '#3b495c',
      pierStroke: '#7dd3fc',
      pierPlank: 'rgba(224, 242, 254, 0.25)',
      bridgeDeck: '#334155',
      bridgeParapet: '#93c5fd',
      bridgeShadow: 'rgba(2, 6, 23, 0.55)',
      blockFills: {
        core: '#26344a',
        commercial: '#212e42',
        residential: '#1a2536',
        workshop: '#202938',
        farm: '#1c2d29',
        dock: '#1a2d3e',
        plaza: '#273850',
        park: '#17342d',
      },
      blockStroke: 'rgba(148, 163, 184, 0.24)',
      parkTreeFill: '#245848',
      parkTreeStroke: '#4ade80',
      buildingShadow: 'rgba(2, 6, 23, 0.54)',
      buildingStroke: '#7890aa',
      buildingRidge: 'rgba(226, 232, 240, 0.34)',
      roofByTier: {
        1: '#2e4159',
        2: '#3f5775',
        3: '#b9652c',
      },
      roofWorkshop: '#38485e',
      roofDock: '#334e64',
      arterialCasing: '#64748b',
      arterialFill: '#2c415c',
      streetCasing: '#475569',
      streetFill: '#23344a',
      alleyCasing: '#334155',
      alleyFill: '#1c2a3c',
      dirtBed: '#37352b',
      dirtVerge: 'rgba(203, 186, 146, 0.45)',
      railBallast: '#1e293b',
      railColor: theme.routes.railwayColor,
      railTieColor: theme.routes.railwayTieColor,
      wallShadow: 'rgba(2, 6, 23, 0.6)',
      wallOuter: '#0f172a',
      wallCore: '#64748b',
      wallCrest: '#38bdf8',
      towerFill: '#475569',
      towerStroke: '#bae6fd',
      gateFill: '#1e293b',
      gateStroke: '#38bdf8',
      railGateAccent: '#38bdf8',
      harborGateAccent: '#2dd4bf',
    };
  }

  if (theme.id === 'modern-atlas') {
    const defaultGround = isRural ? '#edf2e1' : '#f1f3ef';
    return {
      ground: layout?.groundTint && isRural ? safeColor(layout.groundTint, defaultGround) : defaultGround,
      outerMeadow: '#e4ecd6',
      farmFills: ['#dde8c3', '#e7ecc8', '#d4e2ba', '#e3e4be'],
      farmFurrow: 'rgba(92, 118, 66, 0.3)',
      farmBorder: 'rgba(107, 128, 78, 0.45)',
      waterFill: '#8ac0de',
      waterShallow: '#b4d8ec',
      waterStroke: '#34749d',
      waterCurrent: 'rgba(255, 255, 255, 0.42)',
      pierFill: '#a89074',
      pierStroke: '#574736',
      pierPlank: 'rgba(87, 71, 54, 0.32)',
      bridgeDeck: '#f8fafc',
      bridgeParapet: '#475569',
      bridgeShadow: 'rgba(15, 23, 42, 0.2)',
      blockFills: {
        core: '#ece5d8',
        commercial: '#f2e8da',
        residential: '#eaece7',
        workshop: '#e2e6eb',
        farm: '#dde8c3',
        dock: '#dfe6ed',
        plaza: '#e4e7ec',
        park: '#c4dfb7',
      },
      blockStroke: 'rgba(100, 116, 139, 0.28)',
      parkTreeFill: '#78b073',
      parkTreeStroke: '#3c6e44',
      buildingShadow: 'rgba(15, 23, 42, 0.17)',
      buildingStroke: '#475569',
      buildingRidge: 'rgba(255, 255, 255, 0.38)',
      roofByTier: {
        1: '#d8b79a',
        2: '#c98863',
        3: '#b44f44',
      },
      roofWorkshop: '#9aa7b6',
      roofDock: '#a8927c',
      arterialCasing: '#8b7355',
      arterialFill: '#fff9ea',
      streetCasing: '#94a3b8',
      streetFill: '#ffffff',
      alleyCasing: '#cbd5e1',
      alleyFill: '#f8fafc',
      dirtBed: '#e3d4b4',
      dirtVerge: '#967c52',
      railBallast: '#d6dce3',
      railColor: theme.routes.railwayColor,
      railTieColor: theme.routes.railwayTieColor,
      wallShadow: 'rgba(15, 23, 42, 0.22)',
      wallOuter: '#334155',
      wallCore: '#cbd5e1',
      wallCrest: '#64748b',
      towerFill: '#94a3b8',
      towerStroke: '#1e293b',
      gateFill: '#f8fafc',
      gateStroke: '#334155',
      railGateAccent: '#1f2937',
      harborGateAccent: '#0369a1',
    };
  }

  if (theme.id === 'tracing-overlay') {
    const defaultGround = isRural ? '#f5f6ef' : '#f8f7f3';
    return {
      ground: defaultGround,
      outerMeadow: '#f1f3ea',
      farmFills: ['#eef2e5', '#f3f4e8', '#e9efe2', '#f1efe3'],
      farmFurrow: 'rgba(100, 116, 139, 0.26)',
      farmBorder: 'rgba(100, 116, 139, 0.42)',
      waterFill: '#dbeafe',
      waterShallow: '#eff6ff',
      waterStroke: '#2563eb',
      waterCurrent: 'rgba(37, 99, 235, 0.25)',
      pierFill: '#e2e8f0',
      pierStroke: '#334155',
      pierPlank: 'rgba(51, 65, 85, 0.28)',
      bridgeDeck: '#ffffff',
      bridgeParapet: '#334155',
      bridgeShadow: 'rgba(15, 23, 42, 0.14)',
      blockFills: {
        core: '#f1efe9',
        commercial: '#f4f2ec',
        residential: '#f3f4f6',
        workshop: '#eceff3',
        farm: '#eef2e5',
        dock: '#edf2f7',
        plaza: '#e9edf2',
        park: '#e4efe3',
      },
      blockStroke: 'rgba(71, 85, 105, 0.3)',
      parkTreeFill: '#cde2cd',
      parkTreeStroke: '#475569',
      buildingShadow: 'rgba(15, 23, 42, 0.12)',
      buildingStroke: '#334155',
      buildingRidge: 'rgba(255, 255, 255, 0.5)',
      roofByTier: {
        1: '#e8edf2',
        2: '#d5dde6',
        3: '#b9c6d4',
      },
      roofWorkshop: '#dce2e9',
      roofDock: '#e2e6eb',
      arterialCasing: '#475569',
      arterialFill: '#ffffff',
      streetCasing: '#64748b',
      streetFill: '#ffffff',
      alleyCasing: '#94a3b8',
      alleyFill: '#f8fafc',
      dirtBed: '#ece6d8',
      dirtVerge: '#7c6f59',
      railBallast: '#e2e8f0',
      railColor: theme.routes.railwayColor,
      railTieColor: theme.routes.railwayTieColor,
      wallShadow: 'rgba(15, 23, 42, 0.16)',
      wallOuter: '#1e293b',
      wallCore: '#f8fafc',
      wallCrest: '#475569',
      towerFill: '#e2e8f0',
      towerStroke: '#0f172a',
      gateFill: '#ffffff',
      gateStroke: '#1e293b',
      railGateAccent: '#0f172a',
      harborGateAccent: '#0369a1',
    };
  }

  // Default: parchment-fantasy (warm hand-drawn Renaissance / Watabou map look)
  const defaultGround = isRural ? '#e9e1c2' : '#efe5cc';
  return {
    ground: layout?.groundTint ? safeColor(layout.groundTint, defaultGround) : defaultGround,
    outerMeadow: '#e4dbb9',
    farmFills: ['#d9d6a1', '#e3d7a3', '#cdd49f', '#ded199'],
    farmFurrow: 'rgba(116, 94, 52, 0.34)',
    farmBorder: 'rgba(122, 98, 58, 0.48)',
    waterFill: '#a8c6ce',
    waterShallow: '#c9dfde',
    waterStroke: '#4c6e7b',
    waterCurrent: 'rgba(247, 239, 224, 0.46)',
    pierFill: '#9e764d',
    pierStroke: '#573b21',
    pierPlank: 'rgba(66, 43, 22, 0.35)',
    bridgeDeck: '#ded0b4',
    bridgeParapet: '#5a4028',
    bridgeShadow: 'rgba(58, 39, 21, 0.24)',
    blockFills: {
      core: '#e6d8b9',
      commercial: '#e5d7bb',
      residential: '#eadfc6',
      workshop: '#dfd5be',
      farm: '#d9d6a1',
      dock: '#d9ccb2',
      plaza: '#dfd2b4',
      park: '#c5d1a3',
    },
    blockStroke: 'rgba(112, 86, 54, 0.3)',
    parkTreeFill: '#92a673',
    parkTreeStroke: '#475c3c',
    buildingShadow: 'rgba(68, 46, 24, 0.24)',
    buildingStroke: '#4a321e',
    buildingRidge: 'rgba(255, 248, 232, 0.34)',
    roofByTier: {
      1: '#cba073',
      2: '#bc7850',
      3: '#a54f3b',
    },
    roofWorkshop: '#92816f',
    roofDock: '#9c7d5c',
    arterialCasing: '#775a3c',
    arterialFill: '#f7efdd',
    streetCasing: '#8c6f4e',
    streetFill: '#f4ebd8',
    alleyCasing: '#a68b6b',
    alleyFill: '#efe5cf',
    dirtBed: '#d9c397',
    dirtVerge: '#856740',
    railBallast: '#d9cbb3',
    railColor: theme.routes.railwayColor,
    railTieColor: theme.routes.railwayTieColor,
    wallShadow: 'rgba(58, 38, 20, 0.28)',
    wallOuter: '#563e27',
    wallCore: '#ccbba0',
    wallCrest: '#7b5f42',
    towerFill: '#baa688',
    towerStroke: '#47301c',
    gateFill: '#f5ecd9',
    gateStroke: '#4c331e',
    railGateAccent: '#3a2617',
    harborGateAccent: '#3f6473',
  };
}

/* -------------------------------------------------------------------------- */
/* Headless Cartographic Geometry Helpers (Canvas 2D + SVG Shared)            */
/* -------------------------------------------------------------------------- */

function computePolygonCentroid(polygon: readonly Vec2[]): Vec2 {
  if (polygon.length === 0) return [0, 0];
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < polygon.length; i += 1) {
    sx += polygon[i][0];
    sy += polygon[i][1];
  }
  return [sx / polygon.length, sy / polygon.length];
}

function findLongestEdgeAngle(polygon: readonly Vec2[]): number {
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
      // Rotate back to world coordinates
      const p0: Vec2 = [cx + x0 * cosA - y * sinA, cy + x0 * sinA + y * cosA];
      const p1: Vec2 = [cx + x1 * cosA - y * sinA, cy + x1 * sinA + y * cosA];
      segments.push([p0, p1]);
    }
  }

  return segments;
}

/**
 * Computes a subtle roof-ridge highlight line along a building's longest axis
 * so larger structures read with crisp architectural depth rather than flat blobs.
 */
function computeBuildingRidgeSegment(polygon: readonly Vec2[]): [Vec2, Vec2] | null {
  if (polygon.length < 3) return null;
  const [cx, cy] = computePolygonCentroid(polygon);
  const angle = findLongestEdgeAngle(polygon);
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < polygon.length; i += 1) {
    const dx = polygon[i][0] - cx;
    const dy = polygon[i][1] - cy;
    const lx = dx * cosA + dy * sinA;
    const ly = -dx * sinA + dy * cosA;
    if (lx < minX) minX = lx;
    if (lx > maxX) maxX = lx;
    if (ly < minY) minY = ly;
    if (ly > maxY) maxY = ly;
  }

  const lenX = maxX - minX;
  const lenY = maxY - minY;
  if (lenX < 10 || lenY < 5) return null;

  const halfSpan = lenX * 0.34;
  return [
    [cx - halfSpan * cosA, cy - halfSpan * sinA],
    [cx + halfSpan * cosA, cy + halfSpan * sinA],
  ];
}

function normalizeClosedRing(ring: readonly Vec2[]): Vec2[] {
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
 * Splits a closed city wall ring around each gate opening so roads and railways
 * pass cleanly THROUGH the open gates instead of being cut across by solid masonry.
 */
export function splitWallRingByGates(
  outerRing: readonly Vec2[],
  gates: readonly StreetWallGate[],
  thickness: number,
): Vec2[][] {
  const ring = normalizeClosedRing(outerRing);
  if (ring.length < 3) return [];

  if (!gates || gates.length === 0) {
    return [[...ring, ring[0]]];
  }

  const gapRadius = Math.max(11, thickness * 1.45);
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

    // Collect blocked parametric intervals [t0, t1] where segment passes within gapRadius of any gate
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

    // Merge overlapping blocked intervals and emit surviving wall spans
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

  // Stitch last polyline seamlessly into first if they meet at ring[0]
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

/**
 * Selects spaced corner bastion tower positions along the city wall ring,
 * keeping clear of gate openings.
 */
function selectWallBastionPoints(
  outerRing: readonly Vec2[],
  gates: readonly StreetWallGate[],
  thickness: number,
): Vec2[] {
  const ring = normalizeClosedRing(outerRing);
  if (ring.length < 3) return [];

  const gateClearance = Math.max(20, thickness * 2.2);
  const minTowerSpacing = 54;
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

function resolveBuildingRoofColor(
  building: StreetBuildingFootprint,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): string {
  if (theme.id === 'parchment-fantasy' || theme.id === 'modern-atlas') {
    if (building.roofColor && SAFE_COLOR_RE.test(building.roofColor.trim())) {
      return building.roofColor.trim();
    }
  }
  if (building.kind === 'workshop') return palette.roofWorkshop;
  if (building.kind === 'dock') return palette.roofDock;
  const tier = building.heightTier ?? 1;
  return palette.roofByTier[tier] ?? palette.roofByTier[1];
}

function resolveBuildingShadowOffset(heightTier: 1 | 2 | 3 | undefined): [number, number] {
  if (heightTier === 3) return [4.8, 5.2];
  if (heightTier === 2) return [3.3, 3.7];
  return [2.1, 2.5];
}

function computeParkTreeDots(polygon: readonly Vec2[], blockId: string): Vec2[] {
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
    const dist = r * (0.42 + (((hash >> (i * 3)) & 7) / 14));
    dots.push([cx + Math.cos(a) * dist, cy + Math.sin(a) * dist]);
  }
  return dots;
}

/* -------------------------------------------------------------------------- */
/* Canvas 2D Street Layout Painter                                            */
/* -------------------------------------------------------------------------- */

function tracePoly(ctx: CanvasRenderingContext2D, ring: readonly Vec2[]): void {
  if (ring.length < 3) return;
  ctx.moveTo(ring[0][0], ring[0][1]);
  for (let i = 1; i < ring.length; i += 1) {
    ctx.lineTo(ring[i][0], ring[i][1]);
  }
  ctx.closePath();
}

function tracePolyOffset(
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

function traceLine(ctx: CanvasRenderingContext2D, pts: readonly Vec2[]): void {
  if (pts.length < 2) return;
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i += 1) {
    ctx.lineTo(pts[i][0], pts[i][1]);
  }
}

export interface RenderStreetLayoutOptions {
  sceneWidth: number;
  sceneHeight: number;
  scaleComp?: number;
  paperTile?: HTMLCanvasElement | null;
  background?: 'theme' | 'transparent' | string;
  showGrid?: boolean;
  clipBounds?: BBox;
}

function drawStreetRailCanvas(
  ctx: CanvasRenderingContext2D,
  seg: StreetSegment,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  scaleComp: number,
): void {
  if (seg.points.length < 2) return;
  const smoothed = smoothRoutePolyline(seg.points, 4);
  const gauge = Math.max(3.0, Math.min(7.5, seg.width * 0.72 * scaleComp));
  const railW = Math.max(0.95, 1.15 * scaleComp);

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Ballast bed
  ctx.strokeStyle = palette.railBallast;
  ctx.globalAlpha = 0.85;
  ctx.lineWidth = gauge + 4.2 * scaleComp;
  ctx.beginPath();
  traceLine(ctx, smoothed);
  ctx.stroke();

  // Ties / sleepers
  ctx.globalAlpha = 0.92;
  if (theme.id === 'modern-atlas') {
    ctx.strokeStyle = palette.railColor;
    ctx.lineWidth = Math.max(2.2, gauge * 0.65);
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();

    ctx.strokeStyle = palette.railTieColor;
    ctx.lineWidth = Math.max(1.1, gauge * 0.36);
    ctx.setLineDash([6 * scaleComp, 6 * scaleComp]);
    ctx.lineCap = 'butt';
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();
    ctx.setLineDash([]);
  } else {
    const tieSpacing = Math.max(5.5, gauge * 2.0);
    const tieHalf = gauge * 0.9;
    const ties = sampleRouteAlongArc(smoothed, tieSpacing, tieSpacing * 0.5);
    ctx.strokeStyle = palette.railTieColor;
    ctx.lineWidth = Math.max(0.85, railW * 0.92);
    ctx.beginPath();
    for (let i = 0; i < ties.length; i += 1) {
      const t = ties[i];
      ctx.moveTo(
        t.point[0] - t.normal[0] * tieHalf,
        t.point[1] - t.normal[1] * tieHalf,
      );
      ctx.lineTo(
        t.point[0] + t.normal[0] * tieHalf,
        t.point[1] + t.normal[1] * tieHalf,
      );
    }
    ctx.stroke();

    const leftRail = offsetPolyline(smoothed, gauge * 0.46);
    const rightRail = offsetPolyline(smoothed, -gauge * 0.46);
    ctx.strokeStyle = palette.railColor;
    ctx.lineWidth = railW;
    ctx.beginPath();
    traceLine(ctx, leftRail);
    ctx.stroke();
    ctx.beginPath();
    traceLine(ctx, rightRail);
    ctx.stroke();
  }

  ctx.restore();
}

function drawBridgeCanvas(
  ctx: CanvasRenderingContext2D,
  bridge: NonNullable<StreetWaterFeature['bridges']>[number],
  palette: StreetLayoutPalette,
  scaleComp: number,
): void {
  const [x, y] = bridge.position;
  const bw = Math.max(8, bridge.width);
  const halfLen = Math.max(13, bw * 1.15);
  const halfW = bw * 0.58;

  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(bridge.angle);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Water drop shadow
  ctx.fillStyle = palette.bridgeShadow;
  ctx.fillRect(-halfLen + 2.5, -halfW + 3, halfLen * 2, halfW * 2);

  // Stone deck
  ctx.fillStyle = palette.bridgeDeck;
  ctx.fillRect(-halfLen, -halfW, halfLen * 2, halfW * 2);

  // Double parapet walls with subtle flared abutments
  ctx.strokeStyle = palette.bridgeParapet;
  ctx.lineWidth = Math.max(1.4, 1.8 * scaleComp);
  ctx.beginPath();
  ctx.moveTo(-halfLen - 2.5, -halfW - 1.2);
  ctx.lineTo(-halfLen, -halfW);
  ctx.lineTo(halfLen, -halfW);
  ctx.lineTo(halfLen + 2.5, -halfW - 1.2);
  ctx.moveTo(-halfLen - 2.5, halfW + 1.2);
  ctx.lineTo(-halfLen, halfW);
  ctx.lineTo(halfLen, halfW);
  ctx.lineTo(halfLen + 2.5, halfW + 1.2);
  ctx.stroke();

  ctx.restore();
}

function drawGateCanvas(
  ctx: CanvasRenderingContext2D,
  gate: StreetWallGate,
  wallThickness: number,
  palette: StreetLayoutPalette,
  scaleComp: number,
): void {
  const [gx, gy] = gate.position;
  const span = Math.max(11, wallThickness * 1.3);
  const towerR = Math.max(4.4, wallThickness * 0.56);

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
        : palette.gateStroke;

  // Flanking gatehouse twin towers (perpendicular to passage direction)
  for (const side of [-1, 1] as const) {
    const ty = side * span;
    ctx.fillStyle = palette.wallShadow;
    ctx.beginPath();
    ctx.arc(2.2, ty + 2.4, towerR, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = palette.towerFill;
    ctx.strokeStyle = palette.towerStroke;
    ctx.lineWidth = Math.max(1.1, 1.35 * scaleComp);
    ctx.beginPath();
    ctx.arc(0, ty, towerR, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  // Gate arch / threshold bar spanning between the two flanking towers
  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(1.8, 2.2 * scaleComp);
  ctx.beginPath();
  ctx.moveTo(-towerR * 0.55, -span + towerR * 0.5);
  ctx.quadraticCurveTo(towerR * 0.45, 0, -towerR * 0.55, span - towerR * 0.5);
  ctx.stroke();

  if (gate.kind === 'rail_gate') {
    // Double steel rail indicator through the rail gate
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(1.1, 1.3 * scaleComp);
    ctx.beginPath();
    ctx.moveTo(-towerR * 1.35, -2.4);
    ctx.lineTo(towerR * 1.35, -2.4);
    ctx.moveTo(-towerR * 1.35, 2.4);
    ctx.lineTo(towerR * 1.35, 2.4);
    ctx.stroke();
  } else if (gate.kind === 'harbor_gate') {
    // Sea-gate chevron markers
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(1.1, 1.3 * scaleComp);
    ctx.beginPath();
    ctx.moveTo(towerR * 0.2, -span * 0.45);
    ctx.lineTo(towerR * 0.9, 0);
    ctx.lineTo(towerR * 0.2, span * 0.45);
    ctx.stroke();
  }

  ctx.restore();
}

/**
 * Renders the full structured settlement/village street layout onto a Canvas 2D context.
 */
export function renderStreetLayoutToContext(
  ctx: CanvasRenderingContext2D,
  layout: StreetLayoutScene,
  theme: ThemeTokens,
  options: RenderStreetLayoutOptions,
): void {
  const palette = getStreetLayoutPalette(theme, layout);
  const scaleComp = options.scaleComp ?? 1;
  const w = Math.max(1, options.sceneWidth);
  const h = Math.max(1, options.sceneHeight);
  const bg = options.background ?? 'theme';

  // 0. Clean urban parchment / pastoral meadow substrate
  if (bg !== 'transparent') {
    const rx0 = options.clipBounds ? Math.min(0, options.clipBounds[0]) : 0;
    const ry0 = options.clipBounds ? Math.min(0, options.clipBounds[1]) : 0;
    const rw = options.clipBounds ? Math.max(w, options.clipBounds[2]) - rx0 : w;
    const rh = options.clipBounds ? Math.max(h, options.clipBounds[3]) - ry0 : h;

    ctx.save();
    ctx.fillStyle = bg === 'theme' ? palette.ground : bg;
    ctx.fillRect(rx0, ry0, rw, rh);

    // Subtle radial warmth so the town center draws focus gently
    if (bg === 'theme') {
      ctx.save();
      ctx.translate(w * 0.5, h * 0.5);
      ctx.scale(Math.max(1, w * 0.58), Math.max(1, h * 0.58));
      const grad = ctx.createRadialGradient(0, 0, 0.12, 0, 0, 1.0);
      grad.addColorStop(0, 'rgba(255, 255, 255, 0)');
      grad.addColorStop(1, theme.isDark ? 'rgba(2, 6, 23, 0.22)' : 'rgba(92, 74, 48, 0.08)');
      ctx.fillStyle = grad;
      ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
      ctx.restore();
    }

    if (options.paperTile && theme.land.paperTextureOpacity > 0) {
      const pattern = ctx.createPattern(options.paperTile, 'repeat');
      if (pattern) {
        ctx.globalAlpha = Math.min(0.18, theme.land.paperTextureOpacity);
        ctx.fillStyle = pattern;
        ctx.fillRect(0, 0, w, h);
        ctx.globalAlpha = 1;
      }
    }
    ctx.restore();
  }

  if (options.showGrid) {
    const step = Math.max(60, Math.round(w / 16));
    ctx.save();
    ctx.strokeStyle = theme.ocean.gridLine;
    ctx.globalAlpha = 0.65;
    ctx.lineWidth = 0.75;
    ctx.beginPath();
    for (let x = step; x < w; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    for (let y = step; y < h; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  // 1. Agricultural farm parcels (`kind === 'farm'`) with directional plowed furrow lines
  const farmBlocks = layout.blocks.filter((b) => b.kind === 'farm');
  if (farmBlocks.length > 0) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 0; i < farmBlocks.length; i += 1) {
      const blk = farmBlocks[i];
      if (blk.polygon.length < 3) continue;
      const fill =
        palette.farmFills[deterministicHash(blk.id) % palette.farmFills.length];

      ctx.beginPath();
      tracePoly(ctx, blk.polygon);
      ctx.fillStyle = fill;
      ctx.fill();

      const furrows = computeFarmFurrows(blk.polygon, 7.5);
      if (furrows.length > 0) {
        ctx.strokeStyle = palette.farmFurrow;
        ctx.lineWidth = Math.max(0.7, 0.9 * scaleComp);
        ctx.beginPath();
        for (let f = 0; f < furrows.length; f += 1) {
          const [p0, p1] = furrows[f];
          ctx.moveTo(p0[0], p0[1]);
          ctx.lineTo(p1[0], p1[1]);
        }
        ctx.stroke();
      }

      ctx.beginPath();
      tracePoly(ctx, blk.polygon);
      ctx.strokeStyle = palette.farmBorder;
      ctx.lineWidth = Math.max(0.8, 1.05 * scaleComp);
      ctx.stroke();
    }
    ctx.restore();
  }

  // 2. Water features (harbors, rivers, canals, ponds) + wooden piers
  if (layout.waterFeatures.length > 0) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      if (wf.polygon.length >= 3) {
        // Soft outer shallow rim
        ctx.beginPath();
        tracePoly(ctx, wf.polygon);
        ctx.strokeStyle = palette.waterShallow;
        ctx.lineWidth = Math.max(4, 6 * scaleComp);
        ctx.globalAlpha = 0.55;
        ctx.stroke();

        // Main water body
        ctx.globalAlpha = 1;
        ctx.fillStyle = palette.waterFill;
        ctx.fill();

        // Crisp shoreline ink
        ctx.strokeStyle = palette.waterStroke;
        ctx.lineWidth = Math.max(1.1, 1.45 * scaleComp);
        ctx.stroke();
      }

      if (wf.centerline && wf.centerline.length >= 2) {
        ctx.strokeStyle = palette.waterCurrent;
        ctx.lineWidth = Math.max(0.9, 1.2 * scaleComp);
        ctx.setLineDash([12 * scaleComp, 10 * scaleComp]);
        ctx.beginPath();
        traceLine(ctx, wf.centerline);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Wooden piers extending over harbor / river bank
      if (wf.piers && wf.piers.length > 0) {
        for (let p = 0; p < wf.piers.length; p += 1) {
          const pier = wf.piers[p];
          if (pier.length < 3) continue;
          ctx.beginPath();
          tracePolyOffset(ctx, pier, 2, 2.5);
          ctx.fillStyle = palette.bridgeShadow;
          ctx.fill();

          ctx.beginPath();
          tracePoly(ctx, pier);
          ctx.fillStyle = palette.pierFill;
          ctx.fill();
          ctx.strokeStyle = palette.pierStroke;
          ctx.lineWidth = Math.max(0.85, 1.05 * scaleComp);
          ctx.stroke();

          // Subtle cross-plank ticks inside the pier
          const planks = computeFarmFurrows(pier, 5.5);
          if (planks.length > 0) {
            ctx.strokeStyle = palette.pierPlank;
            ctx.lineWidth = Math.max(0.6, 0.75 * scaleComp);
            ctx.beginPath();
            for (let k = 0; k < planks.length; k += 1) {
              ctx.moveTo(planks[k][0][0], planks[k][0][1]);
              ctx.lineTo(planks[k][1][0], planks[k][1][1]);
            }
            ctx.stroke();
          }
        }
      }
    }
    ctx.restore();
  }

  // 3. Functional urban district blocks (`blocks` excluding `'farm'`)
  const urbanBlocks = layout.blocks.filter((b) => b.kind !== 'farm');
  if (urbanBlocks.length > 0) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (let i = 0; i < urbanBlocks.length; i += 1) {
      const blk = urbanBlocks[i];
      if (blk.polygon.length < 3) continue;
      ctx.beginPath();
      tracePoly(ctx, blk.polygon);
      ctx.fillStyle = palette.blockFills[blk.kind] ?? palette.blockFills.residential;
      ctx.fill();
      ctx.strokeStyle = palette.blockStroke;
      ctx.lineWidth = Math.max(0.7, 0.9 * scaleComp);
      ctx.stroke();

      // Park greenery tufts
      if (blk.kind === 'park') {
        const dots = computeParkTreeDots(blk.polygon, blk.id);
        for (let d = 0; d < dots.length; d += 1) {
          const [tx, ty] = dots[d];
          ctx.beginPath();
          ctx.arc(tx, ty, 4.2, 0, Math.PI * 2);
          ctx.fillStyle = palette.parkTreeFill;
          ctx.fill();
          ctx.strokeStyle = palette.parkTreeStroke;
          ctx.lineWidth = Math.max(0.65, 0.8 * scaleComp);
          ctx.stroke();
        }
      } else if (blk.kind === 'plaza') {
        // Subtle civic stone paving centerpiece circle
        const [px, py] = computePolygonCentroid(blk.polygon);
        ctx.beginPath();
        ctx.arc(px, py, 6.5, 0, Math.PI * 2);
        ctx.strokeStyle = palette.blockStroke;
        ctx.lineWidth = Math.max(0.8, 1.0 * scaleComp);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // 4. Architectural building footprints sorted by heightTier (1 -> 2 -> 3)
  const allBuildings: StreetBuildingFootprint[] = [];
  for (let i = 0; i < layout.blocks.length; i += 1) {
    const bList = layout.blocks[i].buildings;
    for (let j = 0; j < bList.length; j += 1) {
      if (bList[j].polygon.length >= 3) {
        allBuildings.push(bList[j]);
      }
    }
  }
  if (allBuildings.length > 0) {
    allBuildings.sort((a, b) => (a.heightTier ?? 1) - (b.heightTier ?? 1));
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    // Pass A: SE drop shadows
    ctx.fillStyle = palette.buildingShadow;
    ctx.beginPath();
    for (let i = 0; i < allBuildings.length; i += 1) {
      const b = allBuildings[i];
      const [ox, oy] = resolveBuildingShadowOffset(b.heightTier);
      tracePolyOffset(ctx, b.polygon, ox, oy);
    }
    ctx.fill();

    // Pass B: Roof fills, crisp architectural outlines & pitched ridge accents
    for (let i = 0; i < allBuildings.length; i += 1) {
      const b = allBuildings[i];
      const tier = b.heightTier ?? 1;
      const roofFill = resolveBuildingRoofColor(b, palette, theme);

      ctx.beginPath();
      tracePoly(ctx, b.polygon);
      ctx.fillStyle = roofFill;
      ctx.fill();

      ctx.strokeStyle =
        theme.id === 'dark-tactical' && tier === 3
          ? '#fbbf24'
          : palette.buildingStroke;
      ctx.lineWidth = Math.max(0.7, (tier === 3 ? 1.25 : tier === 2 ? 1.0 : 0.85) * scaleComp);
      ctx.stroke();

      if (tier >= 2 || b.polygon.length === 4) {
        const ridge = computeBuildingRidgeSegment(b.polygon);
        if (ridge) {
          ctx.strokeStyle = palette.buildingRidge;
          ctx.lineWidth = Math.max(0.65, 0.85 * scaleComp);
          ctx.beginPath();
          ctx.moveTo(ridge[0][0], ridge[0][1]);
          ctx.lineTo(ridge[1][0], ridge[1][1]);
          ctx.stroke();
        }
      }
    }
    ctx.restore();
  }

  // 5. Streets hierarchy (dirt_path -> alley -> street -> arterial -> rail)
  // Draw casings before fills per tier so intersections join cleanly with zero seam overlap!
  if (layout.streets.length > 0) {
    const dirtPaths = layout.streets.filter((s) => s.kind === 'dirt_path' && s.points.length >= 2);
    const alleys = layout.streets.filter((s) => s.kind === 'alley' && s.points.length >= 2);
    const streets = layout.streets.filter((s) => s.kind === 'street' && s.points.length >= 2);
    const arterials = layout.streets.filter((s) => s.kind === 'arterial' && s.points.length >= 2);
    const rails = layout.streets.filter((s) => s.kind === 'rail' && s.points.length >= 2);

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // 5a. Village / country dirt paths (soft earth bed + dashed rural verge)
    if (dirtPaths.length > 0) {
      for (let i = 0; i < dirtPaths.length; i += 1) {
        const seg = dirtPaths[i];
        const smoothed = smoothRoutePolyline(seg.points, 3);
        const baseW = Math.max(3.5, seg.width);
        ctx.strokeStyle = palette.dirtBed;
        ctx.lineWidth = baseW;
        ctx.beginPath();
        traceLine(ctx, smoothed);
        ctx.stroke();

        ctx.strokeStyle = palette.dirtVerge;
        ctx.lineWidth = Math.max(0.9, 1.15 * scaleComp);
        ctx.setLineDash([4.5 * scaleComp, 4.5 * scaleComp]);
        const left = offsetPolyline(smoothed, baseW * 0.48);
        const right = offsetPolyline(smoothed, -baseW * 0.48);
        ctx.beginPath();
        traceLine(ctx, left);
        ctx.stroke();
        ctx.beginPath();
        traceLine(ctx, right);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    const drawCasedStreetTier = (
      segs: readonly StreetSegment[],
      casingColor: string,
      fillColor: string,
      casingDelta: number,
    ): void => {
      if (segs.length === 0) return;
      const smoothedList = segs.map((s) => ({
        pts: smoothRoutePolyline(s.points, 3),
        w: Math.max(2.2, s.width),
      }));

      // Casing pass
      ctx.strokeStyle = casingColor;
      for (let i = 0; i < smoothedList.length; i += 1) {
        ctx.lineWidth = smoothedList[i].w + casingDelta * scaleComp;
        ctx.beginPath();
        traceLine(ctx, smoothedList[i].pts);
        ctx.stroke();
      }
      // Inner road surface pass
      ctx.strokeStyle = fillColor;
      for (let i = 0; i < smoothedList.length; i += 1) {
        ctx.lineWidth = smoothedList[i].w;
        ctx.beginPath();
        traceLine(ctx, smoothedList[i].pts);
        ctx.stroke();
      }
    };

    // 5b. Alleys -> 5c. Secondary streets -> 5d. Main arterial avenues
    drawCasedStreetTier(alleys, palette.alleyCasing, palette.alleyFill, 1.6);
    drawCasedStreetTier(streets, palette.streetCasing, palette.streetFill, 2.2);
    drawCasedStreetTier(arterials, palette.arterialCasing, palette.arterialFill, 3.0);

    // 5e. Entering railways
    for (let i = 0; i < rails.length; i += 1) {
      drawStreetRailCanvas(ctx, rails[i], palette, theme, scaleComp);
    }

    ctx.restore();
  }

  // 6. Bridges spanning over water features
  for (let i = 0; i < layout.waterFeatures.length; i += 1) {
    const bridges = layout.waterFeatures[i].bridges;
    if (!bridges || bridges.length === 0) continue;
    for (let b = 0; b < bridges.length; b += 1) {
      drawBridgeCanvas(ctx, bridges[b], palette, scaleComp);
    }
  }

  // 7. Outer city wall ring + bastions + open gates (STRICTLY skipped for `'rural_village'`)
  if (
    layout.style !== 'rural_village' &&
    layout.wall &&
    layout.wall.outerRing.length >= 3
  ) {
    const wall = layout.wall;
    const thickness = Math.max(4.5, wall.thickness || 7);
    const segments = splitWallRingByGates(wall.outerRing, wall.gates, thickness);
    const bastions = selectWallBastionPoints(wall.outerRing, wall.gates, thickness);

    ctx.save();
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';

    if (segments.length > 0) {
      // Wall drop shadow
      ctx.strokeStyle = palette.wallShadow;
      ctx.lineWidth = thickness + 3.6;
      ctx.beginPath();
      for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i];
        ctx.moveTo(seg[0][0] + 2.8, seg[0][1] + 3.2);
        for (let k = 1; k < seg.length; k += 1) {
          ctx.lineTo(seg[k][0] + 2.8, seg[k][1] + 3.2);
        }
      }
      ctx.stroke();

      // Thick dark masonry casing
      ctx.strokeStyle = palette.wallOuter;
      ctx.lineWidth = thickness + 2.6;
      ctx.beginPath();
      for (let i = 0; i < segments.length; i += 1) {
        traceLine(ctx, segments[i]);
      }
      ctx.stroke();

      // Inner dressed stone parapet walk
      ctx.strokeStyle = palette.wallCore;
      ctx.lineWidth = Math.max(2.2, thickness - 1.2);
      ctx.beginPath();
      for (let i = 0; i < segments.length; i += 1) {
        traceLine(ctx, segments[i]);
      }
      ctx.stroke();

      // Subtle dashed crenellation crest line
      ctx.strokeStyle = palette.wallCrest;
      ctx.lineWidth = Math.max(1.0, thickness * 0.24);
      ctx.setLineDash([4.5 * scaleComp, 4.5 * scaleComp]);
      ctx.beginPath();
      for (let i = 0; i < segments.length; i += 1) {
        traceLine(ctx, segments[i]);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Corner bastion towers
    const bastionR = Math.max(4.0, thickness * 0.62);
    for (let i = 0; i < bastions.length; i += 1) {
      const [bx, by] = bastions[i];
      ctx.fillStyle = palette.wallShadow;
      ctx.beginPath();
      ctx.arc(bx + 2.2, by + 2.4, bastionR, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = palette.towerFill;
      ctx.strokeStyle = palette.towerStroke;
      ctx.lineWidth = Math.max(1.1, 1.35 * scaleComp);
      ctx.beginPath();
      ctx.arc(bx, by, bastionR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // Open gatehouses & arch emblems
    for (let i = 0; i < wall.gates.length; i += 1) {
      drawGateCanvas(ctx, wall.gates[i], thickness, palette, scaleComp);
    }

    ctx.restore();
  }
}

/* -------------------------------------------------------------------------- */
/* 100% Headless True-Vector SVG Builder (`<g id="layer-street-layout">`)     */
/* -------------------------------------------------------------------------- */

function polyPathSvg(ring: readonly Vec2[], fmt: (n: number) => string): string {
  if (ring.length < 3) return '';
  let d = `M${fmt(ring[0][0])},${fmt(ring[0][1])}`;
  for (let i = 1; i < ring.length; i += 1) {
    d += `L${fmt(ring[i][0])},${fmt(ring[i][1])}`;
  }
  return `${d}Z`;
}

function polyPathOffsetSvg(
  ring: readonly Vec2[],
  ox: number,
  oy: number,
  fmt: (n: number) => string,
): string {
  if (ring.length < 3) return '';
  let d = `M${fmt(ring[0][0] + ox)},${fmt(ring[0][1] + oy)}`;
  for (let i = 1; i < ring.length; i += 1) {
    d += `L${fmt(ring[i][0] + ox)},${fmt(ring[i][1] + oy)}`;
  }
  return `${d}Z`;
}

function linePathSvg(pts: readonly Vec2[], fmt: (n: number) => string): string {
  if (pts.length < 2) return '';
  let d = `M${fmt(pts[0][0])},${fmt(pts[0][1])}`;
  for (let i = 1; i < pts.length; i += 1) {
    d += `L${fmt(pts[i][0])},${fmt(pts[i][1])}`;
  }
  return d;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitizeSvgId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  return /^[a-zA-Z_]/.test(cleaned) ? cleaned : `id_${cleaned}`;
}

/**
 * Builds the pure-vector SVG inner content for `<g id="layer-street-layout">`.
 * Strictly zero `<text>`, zero `<image>`, zero `<script>`, always `nonzero` fill rule.
 */
export function buildStreetLayoutSvg(
  layout: StreetLayoutScene,
  theme: ThemeTokens,
  fmt: (n: number) => string,
): string {
  const palette = getStreetLayoutPalette(theme, layout);
  const parts: string[] = [];

  // 1. Farms (`kind === 'farm'`) with boundary-aligned plowed furrows
  const farmBlocks = layout.blocks.filter((b) => b.kind === 'farm');
  if (farmBlocks.length > 0) {
    const farmItems: string[] = [];
    for (let i = 0; i < farmBlocks.length; i += 1) {
      const blk = farmBlocks[i];
      const polyD = polyPathSvg(blk.polygon, fmt);
      if (!polyD) continue;
      const fill = safeColor(
        palette.farmFills[deterministicHash(blk.id) % palette.farmFills.length],
        '#d9d6a1',
      );
      farmItems.push(
        `<path d="${polyD}" fill="${fill}" stroke="${safeColor(palette.farmBorder, '#8b7b4e')}" stroke-width="1" stroke-linejoin="round"/>`,
      );
      const furrows = computeFarmFurrows(blk.polygon, 7.5);
      if (furrows.length > 0) {
        let fD = '';
        for (let f = 0; f < furrows.length; f += 1) {
          const [p0, p1] = furrows[f];
          fD += `M${fmt(p0[0])},${fmt(p0[1])}L${fmt(p1[0])},${fmt(p1[1])}`;
        }
        farmItems.push(
          `<path d="${fD}" fill="none" stroke="${safeColor(palette.farmFurrow, 'rgba(116,94,52,0.34)')}" stroke-width="0.9" stroke-linecap="round"/>`,
        );
      }
    }
    if (farmItems.length > 0) {
      parts.push(`<g id="street-farms">${farmItems.join('')}</g>`);
    }
  }

  // 2. Water features + piers
  if (layout.waterFeatures.length > 0) {
    const waterItems: string[] = [];
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      const polyD = polyPathSvg(wf.polygon, fmt);
      if (polyD) {
        waterItems.push(
          `<path id="street-water-${sanitizeSvgId(wf.id)}" data-water-kind="${escapeXmlAttr(wf.kind)}" d="${polyD}" fill="${safeColor(palette.waterFill, '#a8c6ce')}" stroke="${safeColor(palette.waterStroke, '#4c6e7b')}" stroke-width="1.45" stroke-linejoin="round"/>`,
        );
      }
      if (wf.centerline && wf.centerline.length >= 2) {
        const cD = linePathSvg(wf.centerline, fmt);
        if (cD) {
          waterItems.push(
            `<path d="${cD}" fill="none" stroke="${safeColor(palette.waterCurrent, 'rgba(255,255,255,0.4)')}" stroke-width="1.2" stroke-dasharray="12 10" stroke-linecap="round"/>`,
          );
        }
      }
      if (wf.piers && wf.piers.length > 0) {
        for (let p = 0; p < wf.piers.length; p += 1) {
          const pier = wf.piers[p];
          const pD = polyPathSvg(pier, fmt);
          if (!pD) continue;
          const shD = polyPathOffsetSvg(pier, 2, 2.5, fmt);
          waterItems.push(
            `<path d="${shD}" fill="${safeColor(palette.bridgeShadow, 'rgba(58,39,21,0.24)')}"/>`,
          );
          waterItems.push(
            `<path d="${pD}" fill="${safeColor(palette.pierFill, '#9e764d')}" stroke="${safeColor(palette.pierStroke, '#573b21')}" stroke-width="1.05" stroke-linejoin="round"/>`,
          );
        }
      }
    }
    if (waterItems.length > 0) {
      parts.push(`<g id="street-water">${waterItems.join('')}</g>`);
    }
  }

  // 3. Urban functional district blocks
  const urbanBlocks = layout.blocks.filter((b) => b.kind !== 'farm');
  if (urbanBlocks.length > 0) {
    const blockItems: string[] = [];
    for (let i = 0; i < urbanBlocks.length; i += 1) {
      const blk = urbanBlocks[i];
      const polyD = polyPathSvg(blk.polygon, fmt);
      if (!polyD) continue;
      const fill = safeColor(
        palette.blockFills[blk.kind] ?? palette.blockFills.residential,
        '#eadfc6',
      );
      blockItems.push(
        `<path id="street-block-${sanitizeSvgId(blk.id)}" data-block-kind="${escapeXmlAttr(blk.kind)}" d="${polyD}" fill="${fill}" stroke="${safeColor(palette.blockStroke, 'rgba(112,86,54,0.3)')}" stroke-width="0.9" stroke-linejoin="round"/>`,
      );
      if (blk.kind === 'park') {
        const dots = computeParkTreeDots(blk.polygon, blk.id);
        for (let d = 0; d < dots.length; d += 1) {
          blockItems.push(
            `<circle cx="${fmt(dots[d][0])}" cy="${fmt(dots[d][1])}" r="4.2" fill="${safeColor(palette.parkTreeFill, '#92a673')}" stroke="${safeColor(palette.parkTreeStroke, '#475c3c')}" stroke-width="0.8"/>`,
          );
        }
      } else if (blk.kind === 'plaza') {
        const [px, py] = computePolygonCentroid(blk.polygon);
        blockItems.push(
          `<circle cx="${fmt(px)}" cy="${fmt(py)}" r="6.5" fill="none" stroke="${safeColor(palette.blockStroke, 'rgba(112,86,54,0.3)')}" stroke-width="1"/>`,
        );
      }
    }
    if (blockItems.length > 0) {
      parts.push(`<g id="street-blocks">${blockItems.join('')}</g>`);
    }
  }

  // 4. Buildings with SE shadows + heightTier roofs + ridge detail
  const allBuildings: StreetBuildingFootprint[] = [];
  for (let i = 0; i < layout.blocks.length; i += 1) {
    for (const b of layout.blocks[i].buildings) {
      if (b.polygon.length >= 3) allBuildings.push(b);
    }
  }
  if (allBuildings.length > 0) {
    allBuildings.sort((a, b) => (a.heightTier ?? 1) - (b.heightTier ?? 1));
    let shadowD = '';
    const roofItems: string[] = [];
    let ridgeD = '';
    for (let i = 0; i < allBuildings.length; i += 1) {
      const b = allBuildings[i];
      const tier = b.heightTier ?? 1;
      const [ox, oy] = resolveBuildingShadowOffset(b.heightTier);
      shadowD += polyPathOffsetSvg(b.polygon, ox, oy, fmt);
      const bD = polyPathSvg(b.polygon, fmt);
      const roofFill = safeColor(resolveBuildingRoofColor(b, palette, theme), '#cba073');
      const stroke = safeColor(
        theme.id === 'dark-tactical' && tier === 3 ? '#fbbf24' : palette.buildingStroke,
        '#4a321e',
      );
      const sw = tier === 3 ? '1.25' : tier === 2 ? '1' : '0.85';
      roofItems.push(
        `<path d="${bD}" data-height-tier="${tier}" fill="${roofFill}" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round"/>`,
      );
      if (tier >= 2 || b.polygon.length === 4) {
        const ridge = computeBuildingRidgeSegment(b.polygon);
        if (ridge) {
          ridgeD += `M${fmt(ridge[0][0])},${fmt(ridge[0][1])}L${fmt(ridge[1][0])},${fmt(ridge[1][1])}`;
        }
      }
    }
    const bldgParts: string[] = [];
    if (shadowD) {
      bldgParts.push(
        `<path d="${shadowD}" fill="${safeColor(palette.buildingShadow, 'rgba(68,46,24,0.24)')}"/>`,
      );
    }
    bldgParts.push(...roofItems);
    if (ridgeD) {
      bldgParts.push(
        `<path d="${ridgeD}" fill="none" stroke="${safeColor(palette.buildingRidge, 'rgba(255,248,232,0.34)')}" stroke-width="0.85" stroke-linecap="round"/>`,
      );
    }
    parts.push(`<g id="street-buildings">${bldgParts.join('')}</g>`);
  }

  // 5. Streets (dirt_path -> alley -> street -> arterial -> rail)
  if (layout.streets.length > 0) {
    const streetItems: string[] = [];
    const dirtPaths = layout.streets.filter((s) => s.kind === 'dirt_path' && s.points.length >= 2);
    const alleys = layout.streets.filter((s) => s.kind === 'alley' && s.points.length >= 2);
    const streets = layout.streets.filter((s) => s.kind === 'street' && s.points.length >= 2);
    const arterials = layout.streets.filter((s) => s.kind === 'arterial' && s.points.length >= 2);
    const rails = layout.streets.filter((s) => s.kind === 'rail' && s.points.length >= 2);

    for (const seg of dirtPaths) {
      const smoothed = smoothRoutePolyline(seg.points, 3);
      const baseW = Math.max(3.5, seg.width);
      const d = linePathSvg(smoothed, fmt);
      streetItems.push(
        `<path d="${d}" fill="none" stroke="${safeColor(palette.dirtBed, '#d9c397')}" stroke-width="${fmt(baseW)}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
      const leftD = linePathSvg(offsetPolyline(smoothed, baseW * 0.48), fmt);
      const rightD = linePathSvg(offsetPolyline(smoothed, -baseW * 0.48), fmt);
      streetItems.push(
        `<path d="${leftD}${rightD}" fill="none" stroke="${safeColor(palette.dirtVerge, '#856740')}" stroke-width="1.1" stroke-dasharray="4.5 4.5" stroke-linecap="round"/>`,
      );
    }

    const pushCasedTierSvg = (
      segs: readonly StreetSegment[],
      casing: string,
      fill: string,
      casingDelta: number,
    ): void => {
      if (segs.length === 0) return;
      const prepared = segs.map((s) => ({
        d: linePathSvg(smoothRoutePolyline(s.points, 3), fmt),
        w: Math.max(2.2, s.width),
      }));
      for (const item of prepared) {
        if (!item.d) continue;
        streetItems.push(
          `<path d="${item.d}" fill="none" stroke="${safeColor(casing, '#775a3c')}" stroke-width="${fmt(item.w + casingDelta)}" stroke-linecap="round" stroke-linejoin="round"/>`,
        );
      }
      for (const item of prepared) {
        if (!item.d) continue;
        streetItems.push(
          `<path d="${item.d}" fill="none" stroke="${safeColor(fill, '#f7efdd')}" stroke-width="${fmt(item.w)}" stroke-linecap="round" stroke-linejoin="round"/>`,
        );
      }
    };

    pushCasedTierSvg(alleys, palette.alleyCasing, palette.alleyFill, 1.6);
    pushCasedTierSvg(streets, palette.streetCasing, palette.streetFill, 2.2);
    pushCasedTierSvg(arterials, palette.arterialCasing, palette.arterialFill, 3.0);

    for (const seg of rails) {
      const smoothed = smoothRoutePolyline(seg.points, 4);
      const gauge = Math.max(3.0, Math.min(7.5, seg.width * 0.72));
      const cD = linePathSvg(smoothed, fmt);
      streetItems.push(
        `<path d="${cD}" fill="none" stroke="${safeColor(palette.railBallast, '#d9cbb3')}" stroke-width="${fmt(gauge + 4.2)}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
      const tieSpacing = Math.max(5.5, gauge * 2.0);
      const tieHalf = gauge * 0.9;
      const ties = sampleRouteAlongArc(smoothed, tieSpacing, tieSpacing * 0.5);
      let tiesD = '';
      for (const t of ties) {
        tiesD += `M${fmt(t.point[0] - t.normal[0] * tieHalf)},${fmt(t.point[1] - t.normal[1] * tieHalf)}L${fmt(t.point[0] + t.normal[0] * tieHalf)},${fmt(t.point[1] + t.normal[1] * tieHalf)}`;
      }
      if (tiesD) {
        streetItems.push(
          `<path d="${tiesD}" fill="none" stroke="${safeColor(palette.railTieColor, '#5c3f28')}" stroke-width="1" stroke-linecap="round"/>`,
        );
      }
      const leftD = linePathSvg(offsetPolyline(smoothed, gauge * 0.46), fmt);
      const rightD = linePathSvg(offsetPolyline(smoothed, -gauge * 0.46), fmt);
      streetItems.push(
        `<path d="${leftD}${rightD}" fill="none" stroke="${safeColor(palette.railColor, '#3a2617')}" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    }

    if (streetItems.length > 0) {
      parts.push(`<g id="street-roads">${streetItems.join('')}</g>`);
    }
  }

  // 6. Bridges
  const bridgeItems: string[] = [];
  for (const wf of layout.waterFeatures) {
    if (!wf.bridges) continue;
    for (const br of wf.bridges) {
      const bw = Math.max(8, br.width);
      const halfLen = Math.max(13, bw * 1.15);
      const halfW = bw * 0.58;
      const deg = (br.angle * 180) / Math.PI;
      bridgeItems.push(
        `<g transform="translate(${fmt(br.position[0])},${fmt(br.position[1])}) rotate(${fmt(deg)})">` +
          `<rect x="${fmt(-halfLen + 2.5)}" y="${fmt(-halfW + 3)}" width="${fmt(halfLen * 2)}" height="${fmt(halfW * 2)}" fill="${safeColor(palette.bridgeShadow, 'rgba(58,39,21,0.24)')}"/>` +
          `<rect x="${fmt(-halfLen)}" y="${fmt(-halfW)}" width="${fmt(halfLen * 2)}" height="${fmt(halfW * 2)}" fill="${safeColor(palette.bridgeDeck, '#ded0b4')}"/>` +
          `<path d="M${fmt(-halfLen - 2.5)},${fmt(-halfW - 1.2)}L${fmt(-halfLen)},${fmt(-halfW)}L${fmt(halfLen)},${fmt(-halfW)}L${fmt(halfLen + 2.5)},${fmt(-halfW - 1.2)}M${fmt(-halfLen - 2.5)},${fmt(halfW + 1.2)}L${fmt(-halfLen)},${fmt(halfW)}L${fmt(halfLen)},${fmt(halfW)}L${fmt(halfLen + 2.5)},${fmt(halfW + 1.2)}" fill="none" stroke="${safeColor(palette.bridgeParapet, '#5a4028')}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>` +
          `</g>`,
      );
    }
  }
  if (bridgeItems.length > 0) {
    parts.push(`<g id="street-bridges">${bridgeItems.join('')}</g>`);
  }

  // 7. Outer city wall + bastions + open gates (STRICTLY omitted for `'rural_village'`)
  if (
    layout.style !== 'rural_village' &&
    layout.wall &&
    layout.wall.outerRing.length >= 3
  ) {
    const wall = layout.wall;
    const thickness = Math.max(4.5, wall.thickness || 7);
    const segments = splitWallRingByGates(wall.outerRing, wall.gates, thickness);
    const bastions = selectWallBastionPoints(wall.outerRing, wall.gates, thickness);
    const wallItems: string[] = [];

    if (segments.length > 0) {
      const wallD = segments.map((s) => linePathSvg(s, fmt)).filter(Boolean).join('');
      const shadowD = segments
        .map((s) => linePathSvg(s.map((p) => [p[0] + 2.8, p[1] + 3.2] as Vec2), fmt))
        .filter(Boolean)
        .join('');
      if (shadowD) {
        wallItems.push(
          `<path d="${shadowD}" fill="none" stroke="${safeColor(palette.wallShadow, 'rgba(58,38,20,0.28)')}" stroke-width="${fmt(thickness + 3.6)}" stroke-linejoin="round"/>`,
        );
      }
      if (wallD) {
        wallItems.push(
          `<path d="${wallD}" fill="none" stroke="${safeColor(palette.wallOuter, '#563e27')}" stroke-width="${fmt(thickness + 2.6)}" stroke-linejoin="round"/>`,
        );
        wallItems.push(
          `<path d="${wallD}" fill="none" stroke="${safeColor(palette.wallCore, '#ccbba0')}" stroke-width="${fmt(Math.max(2.2, thickness - 1.2))}" stroke-linejoin="round"/>`,
        );
        wallItems.push(
          `<path d="${wallD}" fill="none" stroke="${safeColor(palette.wallCrest, '#7b5f42')}" stroke-width="${fmt(Math.max(1.0, thickness * 0.24))}" stroke-dasharray="4.5 4.5" stroke-linejoin="round"/>`,
        );
      }
    }

    const bastionR = Math.max(4.0, thickness * 0.62);
    for (const [bx, by] of bastions) {
      wallItems.push(
        `<circle cx="${fmt(bx + 2.2)}" cy="${fmt(by + 2.4)}" r="${fmt(bastionR)}" fill="${safeColor(palette.wallShadow, 'rgba(58,38,20,0.28)')}"/>`,
      );
      wallItems.push(
        `<circle cx="${fmt(bx)}" cy="${fmt(by)}" r="${fmt(bastionR)}" fill="${safeColor(palette.towerFill, '#baa688')}" stroke="${safeColor(palette.towerStroke, '#47301c')}" stroke-width="1.35"/>`,
      );
    }

    const span = Math.max(11, thickness * 1.3);
    const towerR = Math.max(4.4, thickness * 0.56);
    for (const gate of wall.gates) {
      const deg = (gate.angle * 180) / Math.PI;
      const accent = safeColor(
        gate.kind === 'rail_gate'
          ? palette.railGateAccent
          : gate.kind === 'harbor_gate'
            ? palette.harborGateAccent
            : palette.gateStroke,
        '#4c331e',
      );
      const extraMark =
        gate.kind === 'rail_gate'
          ? `<path d="M${fmt(-towerR * 1.35)},-2.4L${fmt(towerR * 1.35)},-2.4M${fmt(-towerR * 1.35)},2.4L${fmt(towerR * 1.35)},2.4" fill="none" stroke="${accent}" stroke-width="1.3" stroke-linecap="round"/>`
          : gate.kind === 'harbor_gate'
            ? `<path d="M${fmt(towerR * 0.2)},${fmt(-span * 0.45)}L${fmt(towerR * 0.9)},0L${fmt(towerR * 0.2)},${fmt(span * 0.45)}" fill="none" stroke="${accent}" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>`
            : '';
      wallItems.push(
        `<g id="street-gate-${sanitizeSvgId(gate.id)}" data-gate-kind="${escapeXmlAttr(gate.kind)}" transform="translate(${fmt(gate.position[0])},${fmt(gate.position[1])}) rotate(${fmt(deg)})">` +
          `<circle cx="0" cy="${fmt(-span)}" r="${fmt(towerR)}" fill="${safeColor(palette.towerFill, '#baa688')}" stroke="${safeColor(palette.towerStroke, '#47301c')}" stroke-width="1.35"/>` +
          `<circle cx="0" cy="${fmt(span)}" r="${fmt(towerR)}" fill="${safeColor(palette.towerFill, '#baa688')}" stroke="${safeColor(palette.towerStroke, '#47301c')}" stroke-width="1.35"/>` +
          `<path d="M${fmt(-towerR * 0.55)},${fmt(-span + towerR * 0.5)}Q${fmt(towerR * 0.45)},0 ${fmt(-towerR * 0.55)},${fmt(span - towerR * 0.5)}" fill="none" stroke="${accent}" stroke-width="2.2" stroke-linecap="round"/>` +
          `${extraMark}</g>`,
      );
    }

    if (wallItems.length > 0) {
      parts.push(`<g id="street-wall">${wallItems.join('')}</g>`);
    }
  }

  return parts.join('');
}
