/**
 * World Map Studio — Wave 7 Crescent Harbor Morphology QA Guards
 * (`tests/engine/wave7-morph-harbor.test.ts`)
 *
 * Verifies `CRESCENT_HARBOR_MODULE` mounted through the real
 * `generateSettlementStreetMap` pipeline on both north-facing (`PORT north`)
 * and south-facing (`PORT south`) harbor cities:
 *   - 100% preserves Wave 6 harbor contracts: zero coordinate drift on
 *     `waterFeatures` & `streets`, zero acute (<35°) arterial scissor crossings,
 *     zero centerline/corridor/junction-fillet building overlaps, and zero
 *     `st-ext-open-*` segments on `PORT north`.
 *   - All `treeAllee` avenues pass `1.0u` dense sampling along centerline and
 *     bilateral normal offsets against water polygons, dock blocks, and bridge
 *     deck OBBs; rejects injected 2-point cross-water straight arterials.
 *   - Coastal wetland wing groves (`harbor-wetland-*`, `<= 40`) stay clear of
 *     water, roads, non-farm blocks, non-farm suburbs, landmarks (incl. wings),
 *     and synthesized/block-attached buildings.
 *   - Bath crescent lawn macro-voids (`central_park`, `intentionalMacroVoid`,
 *     `0` buildings, `courtyard === undefined`), open stone plazas & landmarks
 *     (incl. `wings`) stay un-tinted (`0` mis-paint), `0` bare blocks, and `0`
 *     self-intersecting polygons.
 *   - De-monochromed L/U/T Georgian compound footprints (`>= 30%` non-4-vertex),
 *     diverse `roofStyle` & `toneShift`, high building count, and LOD 1/2 SVG
 *     with `data-void-semantic="central_park"` and 2.5D roof shading (no `evenodd`).
 *   - Zero external RNG drift and strict coordinate-level idempotency across
 *     same-context and `structuredClone` deep-copy re-entry (incl. `postProcessBuildings`).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  STREET_LAYOUT_EXTENSION_KEY,
  buildRenderScene,
  clearEngineCaches,
  generateSettlementStreetMap,
  synthesizeFineUrbanBuildings,
} from '../../src/engine';
import { FastXoshiroPrng } from '../../src/generators/buildingSynthesizer';
import { resolveCityConfig } from '../../src/generators/city/cityConfigAndPalettes';
import { CRESCENT_HARBOR_MODULE } from '../../src/generators/city/morphologies/harbor';
import { MORPHOLOGY_MODULES } from '../../src/generators/city/morphologies/index';
import type {
  CityMorphologyModule,
  MorphologyHookContext,
} from '../../src/generators/city/morphologies/types';
import { buildStreetLayoutSvg, exportToSvg } from '../../src/renderer';
import type {
  BoundaryAnchor,
  CityBlueprintSpec,
  MapDocumentV1,
  RenderedCityLandmark,
  StreetBlockZone,
  StreetBridgeSpec,
  StreetLayoutScene,
  StreetSegment,
  StreetTreeDot,
  Vec2,
} from '../../src/schema';
import { getThemeTokens } from '../../src/themes';

const WIDTH = 1600;
const HEIGHT = 1000;
const TEST_TIMEOUT = 30_000;
const PARCHMENT = getThemeTokens('parchment-fantasy');
const fmt = (n: number): string => (Math.round(n * 100) / 100).toString();

const MODULES_MUT = MORPHOLOGY_MODULES as unknown as Record<string, CityMorphologyModule>;
let originalHarborModule: CityMorphologyModule;

beforeAll(() => {
  originalHarborModule = MODULES_MUT.crescent_harbor;
  MODULES_MUT.crescent_harbor = CRESCENT_HARBOR_MODULE;
});

afterAll(() => {
  MODULES_MUT.crescent_harbor = originalHarborModule;
});

/* -------------------------------------------------------------------------- */
/* Geometry Helpers                                                           */
/* -------------------------------------------------------------------------- */

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function openRing(poly: readonly Vec2[]): Vec2[] {
  if (poly.length < 2) return poly.slice();
  const f = poly[0];
  const l = poly[poly.length - 1];
  return Math.hypot(f[0] - l[0], f[1] - l[1]) < 1e-6 ? poly.slice(0, -1) : poly.slice();
}

function polygonArea(poly: readonly Vec2[]): number {
  const r = openRing(poly);
  let sum = 0;
  for (let i = 0; i < r.length; i += 1) {
    const a = r[i];
    const b = r[(i + 1) % r.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(sum) * 0.5;
}

function centroid(poly: readonly Vec2[]): Vec2 {
  const r = openRing(poly);
  let x = 0;
  let y = 0;
  for (const p of r) {
    x += p[0];
    y += p[1];
  }
  const n = Math.max(1, r.length);
  return [x / n, y / n];
}

function pointInPoly(pt: Vec2, poly: readonly Vec2[]): boolean {
  const r = openRing(poly);
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i, i += 1) {
    const [xi, yi] = r[i];
    const [xj, yj] = r[j];
    const hit =
      yi > pt[1] !== yj > pt[1] &&
      pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi || 1e-9) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

function distPtSeg(pt: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12) return Math.hypot(pt[0] - a[0], pt[1] - a[1]);
  const t = clamp(((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / len2, 0, 1);
  return Math.hypot(pt[0] - (a[0] + dx * t), pt[1] - (a[1] + dy * t));
}

function segIntersectParam(
  a: Vec2,
  b: Vec2,
  c: Vec2,
  d: Vec2,
): { t: number; u: number; angleDeg: number } | null {
  const rX = b[0] - a[0];
  const rY = b[1] - a[1];
  const sX = d[0] - c[0];
  const sY = d[1] - c[1];
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) < 1e-9) return null;
  const qpx = c[0] - a[0];
  const qpy = c[1] - a[1];
  const t = (qpx * sY - qpy * sX) / denom;
  const u = (qpx * rY - qpy * rX) / denom;
  if (t <= 0.04 || t >= 0.96 || u <= 0.04 || u >= 0.96) return null;
  const lr = Math.hypot(rX, rY);
  const ls = Math.hypot(sX, sY);
  if (lr < 1e-6 || ls < 1e-6) return null;
  const cos = Math.max(-1, Math.min(1, Math.abs((rX * sX + rY * sY) / (lr * ls))));
  return { t, u, angleDeg: (Math.acos(cos) * 180) / Math.PI };
}

function segsProperlyCross(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const rX = b[0] - a[0];
  const rY = b[1] - a[1];
  const sX = d[0] - c[0];
  const sY = d[1] - c[1];
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) < 1e-9) return false;
  const qpx = c[0] - a[0];
  const qpy = c[1] - a[1];
  const t = (qpx * sY - qpy * sX) / denom;
  const u = (qpx * rY - qpy * rX) / denom;
  return t > 1e-6 && t < 1 - 1e-6 && u > 1e-6 && u < 1 - 1e-6;
}

function isSimpleOpenPolygon(poly: readonly Vec2[]): boolean {
  const r = openRing(poly);
  const n = r.length;
  if (n < 3) return false;
  for (let i = 0; i < n; i += 1) {
    const a1 = r[i];
    const a2 = r[(i + 1) % n];
    if (Math.hypot(a2[0] - a1[0], a2[1] - a1[1]) < 1e-4) return false;
    for (let j = i + 1; j < n; j += 1) {
      if (j === i + 1 || (i === 0 && j === n - 1)) continue;
      if (segsProperlyCross(a1, a2, r[j], r[(j + 1) % n])) return false;
    }
    for (let k = 0; k < n; k += 1) {
      if (k === i || k === (i + 1) % n) continue;
      if (distPtSeg(r[k], a1, a2) < 1e-3) return false;
    }
  }
  return true;
}

function polygonsOverlap(polyA: readonly Vec2[], polyB: readonly Vec2[]): boolean {
  const a = openRing(polyA);
  const b = openRing(polyB);
  if (a.length < 3 || b.length < 3) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (pointInPoly(a[i], b)) return true;
  }
  for (let i = 0; i < b.length; i += 1) {
    if (pointInPoly(b[i], a)) return true;
  }
  for (let i = 0; i < a.length; i += 1) {
    const a1 = a[i];
    const a2 = a[(i + 1) % a.length];
    for (let j = 0; j < b.length; j += 1) {
      if (segsProperlyCross(a1, a2, b[j], b[(j + 1) % b.length])) return true;
    }
  }
  return false;
}

function pointInBridgeObb(pt: Vec2, br: StreetBridgeSpec, pad = 0): boolean {
  const dx = pt[0] - br.position[0];
  const dy = pt[1] - br.position[1];
  const c = Math.cos(-br.angle);
  const s = Math.sin(-br.angle);
  const along = dx * c - dy * s;
  const across = dx * s + dy * c;
  const rawHalfLen = Math.max(
    (br.length ?? Math.max(24, br.width * 4)) * 0.5,
    (br.length ?? Math.max(br.width * 2.2, 18)) * 0.5,
  );
  const halfLen = rawHalfLen + pad;
  const halfW = br.width * 0.5 + pad;
  return Math.abs(along) <= halfLen && Math.abs(across) <= halfW;
}

function sampleSegmentInclusiveWithNormals(
  pts: readonly Vec2[],
  stepU = 1.0,
): Array<{ pt: Vec2; nx: number; ny: number }> {
  if (pts.length <= 1) return [];
  const out: Array<{ pt: Vec2; nx: number; ny: number }> = [];
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i];
    const b = pts[i + 1];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const nx = -dy / len;
    const ny = dx / len;
    const steps = Math.max(2, Math.ceil(len / stepU));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      out.push({ pt: [a[0] + dx * t, a[1] + dy * t], nx, ny });
    }
  }
  return out;
}

function isOpenStonePlaza(blk: StreetBlockZone): boolean {
  return (
    blk.id === 'plaza-ceremonial-forecourt' ||
    blk.id.startsWith('plaza-bridgehead-') ||
    (blk.kind === 'plaza' &&
      !blk.hasCourtyardGarden &&
      (!blk.courtyard || blk.courtyard.length < 3) &&
      blk.intentionalMacroVoid !== true)
  );
}

function blockOverlapsAnyLandmark(
  open: readonly Vec2[],
  landmarks: readonly RenderedCityLandmark[],
): boolean {
  if (open.length < 3) return false;
  for (const lm of landmarks) {
    if (pointInPoly(lm.position, open)) return true;
    if (lm.footprint.length >= 3 && polygonsOverlap(open, lm.footprint)) return true;
    for (const wing of lm.wings ?? []) {
      if (wing.length >= 3 && polygonsOverlap(open, wing)) return true;
    }
  }
  return false;
}

function circleOverlapsPoly(pt: Vec2, radius: number, poly: readonly Vec2[]): boolean {
  const r = openRing(poly);
  if (r.length < 3) return false;
  if (pointInPoly(pt, r)) return true;
  for (let i = 0; i < r.length; i += 1) {
    if (distPtSeg(pt, r[i], r[(i + 1) % r.length]) < radius) return true;
  }
  return false;
}

function distPtPolyline(pt: Vec2, pts: readonly Vec2[]): number {
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const d = distPtSeg(pt, pts[i], pts[i + 1]);
    if (d < best) best = d;
  }
  return best;
}

/* -------------------------------------------------------------------------- */
/* Case Builders & Snapshots                                                  */
/* -------------------------------------------------------------------------- */

interface HarborTestCase {
  readonly label: string;
  readonly seed: string;
  readonly title: string;
  readonly coastDirection: 'north' | 'east' | 'south' | 'west';
  readonly minBuildings: number;
  readonly blueprint: CityBlueprintSpec;
  readonly boundaryAnchors: BoundaryAnchor[];
}

const HARBOR_CASES: readonly HarborTestCase[] = [
  {
    label: 'PORT_north',
    seed: 'w6-guard-port-north',
    title: '碧澜港',
    coastDirection: 'north',
    minBuildings: 7000,
    blueprint: {
      title: '碧澜港',
      settlementKind: 'port',
      stackMode: 'single',
      morphology: 'crescent_harbor',
      wallRings: 0,
      waterFeatureMode: 'coastal_harbor',
      cityScale: 'grand_city',
      tiers: [{ id: 'floor-1f', zIndex: 0, label: '港口主层', shortCode: '1F' }],
      landmarks: [
        { id: 'lm-port', name: '碧澜港务厅', category: 'harbor', tierId: 'floor-1f', size: 'large' },
        { id: 'lm-mkt', name: '海鲜集市', category: 'market', tierId: 'floor-1f', size: 'medium' },
      ],
      namedStreets: [],
    },
    boundaryAnchors: [
      { id: 'a-n', edge: 'north', edgeOffset: 0.5, position: [800, 0], angleRad: Math.PI * 0.5, kind: 'sea_lane', label: '北航道' },
      { id: 'a-e', edge: 'east', edgeOffset: 0.55, position: [1600, 550], angleRad: Math.PI, kind: 'road', label: '东官道' },
      { id: 'a-w', edge: 'west', edgeOffset: 0.55, position: [0, 550], angleRad: 0, kind: 'road', label: '西官道' },
      { id: 'a-s1', edge: 'south', edgeOffset: 0.35, position: [560, 1000], angleRad: -Math.PI * 0.5, kind: 'road', label: '南商道' },
      { id: 'a-s2', edge: 'south', edgeOffset: 0.65, position: [1040, 1000], angleRad: -Math.PI * 0.5, kind: 'road', label: '东南官道' },
    ],
  },
  {
    label: 'PORT_east',
    seed: 'wave7-crescent-port-east-01',
    title: '东岬新月港',
    coastDirection: 'east',
    minBuildings: 6500,
    blueprint: {
      title: '东岬新月港',
      settlementKind: 'port',
      stackMode: 'single',
      morphology: 'crescent_harbor',
      wallRings: 0,
      waterFeatureMode: 'coastal_harbor',
      cityScale: 'grand_city',
      tiers: [{ id: 'floor-1f', zIndex: 0, label: '港口主层', shortCode: '1F' }],
      landmarks: [
        { id: 'lm-port-e', name: '东岬海事署', category: 'harbor', tierId: 'floor-1f', size: 'large' },
        { id: 'lm-mkt-e', name: '东岸鱼市', category: 'market', tierId: 'floor-1f', size: 'medium' },
      ],
      namedStreets: [],
    },
    boundaryAnchors: [
      { id: 'a-e', edge: 'east', edgeOffset: 0.5, position: [1600, 500], angleRad: Math.PI, kind: 'sea_lane', label: '东航道' },
      { id: 'a-n', edge: 'north', edgeOffset: 0.45, position: [720, 0], angleRad: Math.PI * 0.5, kind: 'road', label: '北海岸道' },
      { id: 'a-s', edge: 'south', edgeOffset: 0.45, position: [720, 1000], angleRad: -Math.PI * 0.5, kind: 'road', label: '南海岸道' },
      { id: 'a-w1', edge: 'west', edgeOffset: 0.35, position: [0, 350], angleRad: 0, kind: 'road', label: '西商道' },
      { id: 'a-w2', edge: 'west', edgeOffset: 0.65, position: [0, 650], angleRad: 0, kind: 'road', label: '西南官道' },
    ],
  },
  {
    label: 'PORT_south',
    seed: 'wave7-crescent-port-south-01',
    title: '南潮新月港',
    coastDirection: 'south',
    minBuildings: 6500,
    blueprint: {
      title: '南潮新月港',
      settlementKind: 'port',
      stackMode: 'single',
      morphology: 'crescent_harbor',
      wallRings: 0,
      waterFeatureMode: 'coastal_harbor',
      cityScale: 'grand_city',
      tiers: [{ id: 'floor-1f', zIndex: 0, label: '港口主层', shortCode: '1F' }],
      landmarks: [
        { id: 'lm-port-s', name: '海事总署', category: 'harbor', tierId: 'floor-1f', size: 'large' },
        { id: 'lm-mkt-s', name: '新月鱼市', category: 'market', tierId: 'floor-1f', size: 'medium' },
      ],
      namedStreets: [],
    },
    boundaryAnchors: [
      { id: 'a-s', edge: 'south', edgeOffset: 0.5, position: [800, 1000], angleRad: -Math.PI * 0.5, kind: 'sea_lane', label: '南航道' },
      { id: 'a-e', edge: 'east', edgeOffset: 0.45, position: [1600, 450], angleRad: Math.PI, kind: 'road', label: '东海岸道' },
      { id: 'a-w', edge: 'west', edgeOffset: 0.45, position: [0, 450], angleRad: 0, kind: 'road', label: '西海岸道' },
      { id: 'a-n1', edge: 'north', edgeOffset: 0.35, position: [560, 0], angleRad: Math.PI * 0.5, kind: 'road', label: '北商道' },
      { id: 'a-n2', edge: 'north', edgeOffset: 0.65, position: [1040, 0], angleRad: Math.PI * 0.5, kind: 'road', label: '东北官道' },
    ],
  },
  {
    label: 'PORT_west',
    seed: 'wave7-crescent-port-west-01',
    title: '西湾新月港',
    coastDirection: 'west',
    minBuildings: 6500,
    blueprint: {
      title: '西湾新月港',
      settlementKind: 'port',
      stackMode: 'single',
      morphology: 'crescent_harbor',
      wallRings: 0,
      waterFeatureMode: 'coastal_harbor',
      cityScale: 'grand_city',
      tiers: [{ id: 'floor-1f', zIndex: 0, label: '港口主层', shortCode: '1F' }],
      landmarks: [
        { id: 'lm-port-w', name: '西湾港务厅', category: 'harbor', tierId: 'floor-1f', size: 'large' },
        { id: 'lm-mkt-w', name: '西岸鱼市', category: 'market', tierId: 'floor-1f', size: 'medium' },
      ],
      namedStreets: [],
    },
    boundaryAnchors: [
      { id: 'a-w', edge: 'west', edgeOffset: 0.5, position: [0, 500], angleRad: 0, kind: 'sea_lane', label: '西航道' },
      { id: 'a-n', edge: 'north', edgeOffset: 0.55, position: [880, 0], angleRad: Math.PI * 0.5, kind: 'road', label: '北海岸道' },
      { id: 'a-s', edge: 'south', edgeOffset: 0.55, position: [880, 1000], angleRad: -Math.PI * 0.5, kind: 'road', label: '南海岸道' },
      { id: 'a-e1', edge: 'east', edgeOffset: 0.35, position: [1600, 350], angleRad: Math.PI, kind: 'road', label: '东商道' },
      { id: 'a-e2', edge: 'east', edgeOffset: 0.65, position: [1600, 650], angleRad: Math.PI, kind: 'road', label: '东南官道' },
    ],
  },
];

function buildHarborScene(
  tc: HarborTestCase,
  mod: CityMorphologyModule,
): { doc: MapDocumentV1; layout: StreetLayoutScene } {
  clearEngineCaches();
  MODULES_MUT.crescent_harbor = mod;
  const doc = generateSettlementStreetMap({
    seed: tc.seed,
    title: tc.title,
    settlementKind: 'port',
    scaleKind: 'settlement',
    childBounds: { width: WIDTH, height: HEIGHT },
    cityBlueprint: {...tc.blueprint, urbanPattern:true},
    boundaryAnchors: tc.boundaryAnchors,
    terrainContext: {
      elevation: 0.48,
      elevationMeters: 18,
      biome: 'grassland',
      temperature: 0.6,
      moisture: 0.62,
      coastDirection: tc.coastDirection,
      seaEdge: tc.coastDirection,
    },
  });
  const layout = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene;
  return { doc, layout };
}

function measureRoadAndJunctionOverlaps(
  layout: StreetLayoutScene,
  buildings: ReturnType<typeof synthesizeFineUrbanBuildings>['buildings'],
) {
  const roads = layout.streets.filter((s) => s.kind !== 'rail' && !s.elevated && s.points.length >= 2);
  let centerlineHits = 0;
  let corridorHits = 0;
  let junctionBldOverlaps = 0;

  const CELL = 40;
  const roadGrid = new Map<string, StreetSegment[]>();
  for (const s of roads) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of s.points) {
      if (p[0] < minX) minX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] > maxY) maxY = p[1];
    }
    const pad = s.width * 0.5 + 2;
    for (let gx = Math.floor((minX - pad) / CELL); gx <= Math.floor((maxX + pad) / CELL); gx += 1) {
      for (let gy = Math.floor((minY - pad) / CELL); gy <= Math.floor((maxY + pad) / CELL); gy += 1) {
        const key = `${gx},${gy}`;
        let arr = roadGrid.get(key);
        if (!arr) {
          arr = [];
          roadGrid.set(key, arr);
        }
        arr.push(s);
      }
    }
  }

  for (const bld of buildings) {
    const c = centroid(bld.polygon);
    const ring = openRing(bld.polygon);
    const seen = new Set<string>();
    const gx = Math.floor(c[0] / CELL);
    const gy = Math.floor(c[1] / CELL);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const list = roadGrid.get(`${gx + dx},${gy + dy}`);
        if (!list) continue;
        for (const s of list) {
          if (seen.has(s.id)) continue;
          seen.add(s.id);
          const halfW = s.width * 0.5;
          let hitCenter = false;
          let hitCorridor = false;
          for (let i = 0; i < s.points.length - 1; i += 1) {
            const a = s.points[i];
            const b = s.points[i + 1];
            const mid: Vec2 = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
            if (pointInPoly(mid, ring) || pointInPoly(a, ring) || pointInPoly(b, ring)) {
              hitCenter = true;
              hitCorridor = true;
              break;
            }
            if (distPtSeg(c, a, b) < halfW * 0.72) {
              hitCorridor = true;
            }
          }
          if (hitCenter) centerlineHits += 1;
          else if (hitCorridor) corridorHits += 1;
        }
      }
    }
  }

  const junctions = layout.junctions ?? [];
  const bldEntries = buildings.map((b) => ({ c: centroid(b.polygon), ring: openRing(b.polygon) }));
  for (const j of junctions) {
    const r = j.maxHalfWidth + Math.min(j.maxHalfWidth * 0.25, 0.3);
    const [jx, jy] = j.position;
    for (const be of bldEntries) {
      if (Math.hypot(be.c[0] - jx, be.c[1] - jy) > r + 14) continue;
      if (pointInPoly(j.position, be.ring)) {
        junctionBldOverlaps += 1;
        continue;
      }
      for (let i = 0; i < be.ring.length; i += 1) {
        if (distPtSeg(j.position, be.ring[i], be.ring[(i + 1) % be.ring.length]) < r * 0.9) {
          junctionBldOverlaps += 1;
          break;
        }
      }
    }
  }

  const arterials = layout.streets.filter((s) => s.kind === 'arterial' && !s.elevated);
  let acuteArterialCrossings = 0;
  for (let i = 0; i < arterials.length; i += 1) {
    const a = arterials[i];
    for (let j = i + 1; j < arterials.length; j += 1) {
      const b = arterials[j];
      for (let p = 0; p < a.points.length - 1; p += 1) {
        for (let q = 0; q < b.points.length - 1; q += 1) {
          const hit = segIntersectParam(a.points[p], a.points[p + 1], b.points[q], b.points[q + 1]);
          if (hit && hit.angleDeg < 35) acuteArterialCrossings += 1;
        }
      }
    }
  }

  return { centerlineHits, corridorHits, junctionBldOverlaps, acuteArterialCrossings };
}

function clonePoints(pts: readonly Vec2[]): Vec2[] {
  return pts.map((p) => [p[0], p[1]]);
}

function snapshotWaterFeatures(list: readonly MorphologyHookContext['waterFeatures'][number][]) {
  return list.map((w) => ({
    id: w.id,
    kind: w.kind,
    polygon: clonePoints(w.polygon),
    centerline: w.centerline ? clonePoints(w.centerline) : undefined,
  }));
}

function snapshotStreets(list: readonly StreetSegment[]) {
  return list.map((s) => ({
    id: s.id,
    kind: s.kind,
    width: s.width,
    treeAllee: s.treeAllee,
    style: s.style,
    elevated: s.elevated,
    points: clonePoints(s.points),
  }));
}

function snapshotStreetGeometry(list: readonly StreetSegment[]) {
  return list.map((s) => ({
    id: s.id,
    kind: s.kind,
    width: s.width,
    points: clonePoints(s.points),
  }));
}

function snapshotBlocks(list: readonly StreetBlockZone[]) {
  return list.map((b) => ({
    id: b.id,
    kind: b.kind,
    zoneArchetype: b.zoneArchetype,
    voidSemantic: b.voidSemantic,
    intentionalMacroVoid: b.intentionalMacroVoid,
    hasCourtyardGarden: b.hasCourtyardGarden,
    courtyard: b.courtyard ? clonePoints(b.courtyard) : undefined,
    polygon: clonePoints(b.polygon),
    buildingCount: b.buildings.length,
  }));
}

function snapshotTrees(list: readonly StreetTreeDot[]) {
  return list.map((t) => ({
    position: [t.position[0], t.position[1]] as Vec2,
    radius: t.radius,
    kind: t.kind,
    clusterId: t.clusterId,
  }));
}

function buildHookContextFromLayout(
  layout: StreetLayoutScene,
  tc: HarborTestCase,
  seed: string,
): MorphologyHookContext {
  const rng = FastXoshiroPrng.fromSeed(seed);
  const metersPerUnit = layout.metersPerUnit ?? 5.0;
  const config = resolveCityConfig('port', tc.blueprint, tc.boundaryAnchors, metersPerUnit, rng);
  const cx = layout.coreCenter?.[0] ?? WIDTH * 0.5;
  const cy = layout.coreCenter?.[1] ?? HEIGHT * 0.5;
  return {
    config,
    subtype: config.morphologySubtype ?? 'default',
    width: WIDTH,
    height: HEIGHT,
    bounds: [0, 0, WIDTH, HEIGHT],
    center: [cx, cy],
    cx,
    cy,
    rx: WIDTH * config.rxRatio,
    ry: HEIGHT * config.ryRatio,
    metersPerUnit,
    rng,
    waterFeatures: layout.waterFeatures,
    streets: layout.streets,
    walls: layout.walls ?? [],
    blocks: layout.blocks,
    suburbZones: layout.suburbZones ?? [],
    landmarks: layout.landmarks ?? [],
    trees: layout.trees ?? [],
    districtLabels: layout.districtLabels ?? [],
    marketStalls: layout.marketStalls ?? [],
    junctions: layout.junctions ?? [],
    culDeSacs: layout.culDeSacs ?? [],
  };
}

function cloneHookCtx(src: MorphologyHookContext, seed: string): MorphologyHookContext {
  return {
    ...src,
    rng: FastXoshiroPrng.fromSeed(seed),
    waterFeatures: structuredClone(src.waterFeatures),
    streets: structuredClone(src.streets),
    walls: structuredClone(src.walls),
    blocks: structuredClone(src.blocks),
    suburbZones: structuredClone(src.suburbZones),
    landmarks: structuredClone(src.landmarks),
    trees: structuredClone(src.trees),
    districtLabels: structuredClone(src.districtLabels),
    marketStalls: structuredClone(src.marketStalls),
    junctions: structuredClone(src.junctions),
    culDeSacs: structuredClone(src.culDeSacs),
  };
}

/* -------------------------------------------------------------------------- */
/* Test Suites                                                                */
/* -------------------------------------------------------------------------- */

describe('Wave 7 crescent_harbor morphology module (mounted full pipeline, N/E/S/W ports)', () => {
  it(
    'preserves Wave 6 harbor/road geometry, zero acute crossings, dry 1.0u treeAllee avenues (incl. 2pt cross-water rejection), and clean wetland groves',
    () => {
      expect(CRESCENT_HARBOR_MODULE.id).toBe('crescent_harbor');
      expect(typeof CRESCENT_HARBOR_MODULE.postProcessMacro).toBe('function');
      expect(typeof CRESCENT_HARBOR_MODULE.postProcessBlocks).toBe('function');
      expect(typeof CRESCENT_HARBOR_MODULE.postProcessBuildings).toBe('function');

      for (const tc of HARBOR_CASES) {
        const baseline = buildHarborScene(tc, originalHarborModule);
        const baselineWater = snapshotWaterFeatures(baseline.layout.waterFeatures);
        const baselineStreetGeom = snapshotStreetGeometry(baseline.layout.streets);

        const { layout } = buildHarborScene(tc, CRESCENT_HARBOR_MODULE);

        // Zero geometric coordinate drift on waterFeatures & streets vs Wave 6 baseline.
        expect(
          snapshotWaterFeatures(layout.waterFeatures),
          `${tc.label} waterFeatures unchanged`,
        ).toEqual(baselineWater);
        expect(
          snapshotStreetGeometry(layout.streets),
          `${tc.label} street coordinates unchanged`,
        ).toEqual(baselineStreetGeom);

        const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
        const ov = measureRoadAndJunctionOverlaps(layout, synth.buildings);
        expect(ov.centerlineHits, `${tc.label} centerline hits`).toBe(0);
        expect(ov.corridorHits, `${tc.label} corridor hits`).toBe(0);
        expect(ov.junctionBldOverlaps, `${tc.label} junction fillet overlaps`).toBe(0);
        expect(ov.acuteArterialCrossings, `${tc.label} acute (<35°) arterial crossings`).toBe(0);
        if (tc.label === 'PORT_north') {
          expect(layout.streets.filter((s) => s.id.startsWith('st-ext-open-'))).toHaveLength(0);
        }

        // All treeAllee avenues pass endpoint-inclusive 1.0u sampling against water, piers, docks, and outward-padded bridge OBBs.
        const mpu = layout.metersPerUnit ?? 5.0;
        const rScale = clamp(1.4 / Math.max(0.01, mpu), 0.35, 1.15);
        const unitScale = clamp(2.0 / Math.max(0.01, mpu), 0.34, 1.35);
        const pierPolys: Vec2[][] = layout.waterFeatures.flatMap((wf) => wf.piers ?? []);
        const dockBlocks = layout.blocks.filter((b) => b.kind === 'dock');
        const bridges: StreetBridgeSpec[] = layout.waterFeatures.flatMap((wf) => wf.bridges ?? []);
        const alleeStreets = layout.streets.filter((s) => s.treeAllee === true);
        expect(alleeStreets.length, `${tc.label} has dry treeAllee avenues`).toBeGreaterThanOrEqual(1);

        const badAllees: string[] = [];
        for (const st of alleeStreets) {
          if (
            st.id.startsWith('st-bridge-') ||
            st.id.startsWith('st-ext-') ||
            st.elevated === true ||
            st.kind === 'alley' ||
            st.kind === 'passage' ||
            st.kind === 'rail' ||
            st.style === 'monumental_bridge' ||
            st.style === 'viaduct'
          ) {
            badAllees.push(`${st.id}:meta`);
            continue;
          }
          const offsetRScale = st.width * 0.5 + Math.max(1.4, 2.3 * rScale);
          const offsetUnitScale = st.width * 0.5 + Math.max(1.4, 2.3 * unitScale);
          const offset = Math.max(offsetRScale, offsetUnitScale);
          for (const smp of sampleSegmentInclusiveWithNormals(st.points, 1.0)) {
            const checkPts: Vec2[] = [
              smp.pt,
              [smp.pt[0] + smp.nx * offset, smp.pt[1] + smp.ny * offset],
              [smp.pt[0] - smp.nx * offset, smp.pt[1] - smp.ny * offset],
            ];
            const hitsBad = checkPts.some(
              (pt) =>
                layout.waterFeatures.some((wf) => pointInPoly(pt, wf.polygon)) ||
                pierPolys.some((pier) => pier.length >= 3 && pointInPoly(pt, pier)) ||
                dockBlocks.some((dk) => pointInPoly(pt, dk.polygon)) ||
                bridges.some((br) => pointInBridgeObb(pt, br, 0.35)),
            );
            if (hitsBad) {
              badAllees.push(`${st.id}:water_pier_dock_or_bridge`);
              break;
            }
          }
        }
        expect(badAllees, `${tc.label} bad treeAllee avenues`).toEqual([]);

        // Injected 2-point cross-water straight arterial must be stripped of treeAllee.
        const firstWater = layout.waterFeatures.find((w) => w.polygon.length >= 3);
        expect(firstWater, `${tc.label} has coastal water polygon`).toBeDefined();
        const wPts = openRing(firstWater!.polygon);
        const wXs = wPts.map((p) => p[0]);
        const wYs = wPts.map((p) => p[1]);
        const wMidY = (Math.min(...wYs) + Math.max(...wYs)) * 0.5;
        const testCtx = cloneHookCtx(
          buildHookContextFromLayout(layout, tc, `${tc.seed}-2pt`),
          `${tc.seed}-2pt`,
        );
        testCtx.streets.push({
          id: 'st-test-2pt-cross-harbor',
          kind: 'arterial',
          width: 8,
          treeAllee: true,
          points: [
            [Math.min(...wXs) - 80, wMidY],
            [Math.max(...wXs) + 80, wMidY],
          ],
        });
        CRESCENT_HARBOR_MODULE.postProcessMacro?.(testCtx);
        expect(
          testCtx.streets.find((s) => s.id === 'st-test-2pt-cross-harbor')?.treeAllee,
          `${tc.label} rejects 2pt cross-water treeAllee`,
        ).toBeFalsy();

        // Coastal wetland wing groves (<= 40) clear of water, roads, blocks, suburbs, landmarks & buildings.
        const wetlands = (layout.trees ?? []).filter(
          (t) => t.clusterId?.startsWith('harbor-wetland-') === true,
        );
        expect(wetlands.length, `${tc.label} wetland grove cap`).toBeLessThanOrEqual(40);
        const allBuildings = [...synth.buildings, ...layout.blocks.flatMap((b) => b.buildings)];
        const nonFarmBlocks = layout.blocks.filter((b) => b.kind !== 'farm');
        const nonFarmSuburbs = (layout.suburbZones ?? []).filter((b) => b.kind !== 'farm');
        const wetlandViolations: string[] = [];
        for (const tree of wetlands) {
          const r = tree.radius;
          if (tree.kind !== 'grove') {
            wetlandViolations.push(`kind:${tree.kind}`);
            continue;
          }
          if (layout.waterFeatures.some((wf) => circleOverlapsPoly(tree.position, r, wf.polygon))) {
            wetlandViolations.push('water');
            continue;
          }
          if (pierPolys.some((pier) => pier.length >= 3 && circleOverlapsPoly(tree.position, r, pier))) {
            wetlandViolations.push('pier');
            continue;
          }
          if (
            layout.streets.some(
              (st) =>
                st.points.length >= 2 &&
                distPtPolyline(tree.position, st.points) < st.width * 0.5 + r,
            )
          ) {
            wetlandViolations.push('road');
            continue;
          }
          if (nonFarmBlocks.some((b) => circleOverlapsPoly(tree.position, r, b.polygon))) {
            wetlandViolations.push('block');
            continue;
          }
          if (nonFarmSuburbs.some((b) => circleOverlapsPoly(tree.position, r, b.polygon))) {
            wetlandViolations.push('suburb');
            continue;
          }
          const hitLm = (layout.landmarks ?? []).some(
            (lm) =>
              Math.hypot(tree.position[0] - lm.position[0], tree.position[1] - lm.position[1]) <
                r + 2 ||
              (lm.footprint.length >= 3 && circleOverlapsPoly(tree.position, r, lm.footprint)) ||
              (lm.wings ?? []).some(
                (w) => w.length >= 3 && circleOverlapsPoly(tree.position, r, w),
              ),
          );
          if (hitLm) {
            wetlandViolations.push('landmark');
            continue;
          }
          if (allBuildings.some((b) => circleOverlapsPoly(tree.position, r, b.polygon))) {
            wetlandViolations.push('building');
          }
        }
        expect(wetlandViolations, `${tc.label} wetland placement violations`).toEqual([]);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'creates Bath crescent lawn macro-voids (central_park), protects open stone plazas & landmarks (incl. wings), leaves zero bare blocks & zero self-intersections',
    () => {
      for (const tc of HARBOR_CASES) {
        const { layout } = buildHarborScene(tc, CRESCENT_HARBOR_MODULE);
        const landmarks = layout.landmarks ?? [];

        // Zero self-intersecting polygons on blocks and water features.
        for (const wf of layout.waterFeatures) {
          expect(isSimpleOpenPolygon(wf.polygon), `${tc.label} wf ${wf.id} simple`).toBe(true);
        }
        for (const blk of layout.blocks) {
          if (blk.polygon.length >= 3) {
            expect(isSimpleOpenPolygon(blk.polygon), `${tc.label} blk ${blk.id} simple`).toBe(true);
          }
        }

        // Bath crescent lawn macro-voids (central_park) capped at <= 3.5% of non-farm urban block area.
        const lawns = layout.blocks.filter(
          (b) => b.intentionalMacroVoid === true && b.voidSemantic === 'central_park',
        );
        expect(lawns.length, `${tc.label} Bath crescent lawn count`).toBeGreaterThanOrEqual(1);
        expect(lawns.length, `${tc.label} Bath crescent lawn cap`).toBeLessThanOrEqual(2);
        const totalUrbanArea = layout.blocks
          .filter((b) => b.kind !== 'farm')
          .reduce((sum, b) => sum + polygonArea(b.polygon), 0);
        const totalLawnArea = lawns.reduce((sum, b) => sum + polygonArea(b.polygon), 0);
        expect(totalUrbanArea, `${tc.label} positive non-farm urban area`).toBeGreaterThan(0);
        expect(
          totalLawnArea / totalUrbanArea,
          `${tc.label} central_park <= 3.5% of non-farm urban area`,
        ).toBeLessThanOrEqual(0.035);
        for (const lawn of lawns) {
          expect(lawn.kind).toBe('park');
          expect(lawn.buildings.length).toBe(0);
          expect(lawn.courtyard).toBeUndefined();
        }

        const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
        const allBuildings = [...synth.buildings, ...layout.blocks.flatMap((b) => b.buildings)];
        let lawnBuildings = 0;
        for (const bld of allBuildings) {
          if (lawns.some((vb) => polygonsOverlap(bld.polygon, vb.polygon))) {
            lawnBuildings += 1;
          }
        }
        expect(lawnBuildings, `${tc.label} zero building polygons overlapping central_park`).toBe(0);

        // Open stone plazas & landmark-overlapping blocks (incl. wings) remain un-tinted; zero bare blocks.
        const paintedProtected: string[] = [];
        const bareBlocks: string[] = [];
        for (const blk of layout.blocks) {
          if (blk.kind === 'farm' || blk.kind === 'dock') continue;
          const open = openRing(blk.polygon);
          if (blockOverlapsAnyLandmark(open, landmarks) || isOpenStonePlaza(blk)) {
            if (blk.voidSemantic !== undefined || blk.intentionalMacroVoid === true) {
              paintedProtected.push(`${blk.id}:${blk.voidSemantic ?? 'macro'}`);
            }
            continue;
          }
          if (!blk.voidSemantic) {
            bareBlocks.push(blk.id);
          }
        }
        expect(paintedProtected, `${tc.label} protected plazas/landmarks un-tinted`).toEqual([]);
        expect(bareBlocks, `${tc.label} zero bare blocks`).toEqual([]);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'synthesizes >= 30% non-4-vertex Georgian L/U/T footprints, diverse roofStyle & toneShift, high building count, and LOD 1/2 SVG with 2.5D shading',
    () => {
      for (const tc of HARBOR_CASES) {
        const { doc, layout } = buildHarborScene(tc, CRESCENT_HARBOR_MODULE);
        layout.fineBuildingSeed = `${layout.fineBuildingSeed ?? tc.seed}::fresh-pass`;
        clearEngineCaches();
        const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);

        expect(
          synth.buildings.length,
          `${tc.label} high building count (>= ${tc.minBuildings})`,
        ).toBeGreaterThanOrEqual(tc.minBuildings);

        const nonRectCount = synth.buildings.filter((b) => openRing(b.polygon).length > 4).length;
        const nonRectRatio = nonRectCount / Math.max(1, synth.buildings.length);
        expect(nonRectRatio, `${tc.label} L/U/T Georgian compound ratio`).toBeGreaterThanOrEqual(0.3);

        const roofStyles = new Set(
          synth.buildings
            .map((b) => b.roofStyle)
            .filter((s): s is NonNullable<typeof s> => typeof s === 'string' && s.length > 0),
        );
        expect(roofStyles.size, `${tc.label} diverse roofStyle`).toBeGreaterThanOrEqual(2);

        const toneBuckets = new Set(
          synth.buildings
            .map((b) => b.toneShift)
            .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
            .map((v) => Math.round(v * 10) / 10),
        );
        expect(toneBuckets.size, `${tc.label} diverse toneShift`).toBeGreaterThanOrEqual(8);

        const macroSvg = buildStreetLayoutSvg(layout, PARCHMENT, fmt, {
          sceneWidth: WIDTH,
          sceneHeight: HEIGHT,
          lodZoom: 1.0,
        });
        const detailSvg = buildStreetLayoutSvg(layout, PARCHMENT, fmt, {
          sceneWidth: WIDTH,
          sceneHeight: HEIGHT,
          lodZoom: 2.0,
        });
        const fullSvg = exportToSvg(buildRenderScene(doc), doc, PARCHMENT);

        expect(macroSvg, `${tc.label} macro SVG central_park`).toContain(
          'data-void-semantic="central_park"',
        );
        expect(fullSvg, `${tc.label} full SVG central_park`).toContain(
          'data-void-semantic="central_park"',
        );
        expect(macroSvg, `${tc.label} macro 2.5D roof shading`).toMatch(
          /rgba\(255,248,232,0\.32\)|rgba\(54,38,22,0\.18\)/,
        );
        expect(detailSvg, `${tc.label} detail 2.5D roof shading`).toMatch(/fill-opacity=/);
        expect(macroSvg).not.toMatch(/evenodd/i);
        expect(detailSvg).not.toMatch(/evenodd/i);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'maintains zero external RNG drift and 100% coordinate-level idempotency across same-ctx and structuredClone deep-copy re-entry',
    () => {
      for (const tc of HARBOR_CASES) {
        const { layout } = buildHarborScene(tc, CRESCENT_HARBOR_MODULE);
        const rngSeed = `${tc.seed}-rng-drift-guard`;
        const controlNext = FastXoshiroPrng.fromSeed(rngSeed).next();

        const sameCtx = cloneHookCtx(buildHookContextFromLayout(layout, tc, rngSeed), rngSeed);
        const waterBefore = snapshotWaterFeatures(sameCtx.waterFeatures);
        const streetsBefore = snapshotStreets(sameCtx.streets);
        const blocksBefore = snapshotBlocks(sameCtx.blocks);
        const treesBefore = snapshotTrees(sameCtx.trees);

        CRESCENT_HARBOR_MODULE.postProcessMacro?.(sameCtx);
        CRESCENT_HARBOR_MODULE.postProcessBlocks?.(sameCtx);
        CRESCENT_HARBOR_MODULE.postProcessBuildings?.(sameCtx, []);

        expect(sameCtx.rng.next(), `${tc.label} zero external RNG drift`).toBe(controlNext);
        expect(snapshotWaterFeatures(sameCtx.waterFeatures)).toEqual(waterBefore);
        expect(snapshotStreets(sameCtx.streets)).toEqual(streetsBefore);
        expect(snapshotBlocks(sameCtx.blocks)).toEqual(blocksBefore);
        expect(snapshotTrees(sameCtx.trees)).toEqual(treesBefore);

        // Deep-copy re-entry with fresh MorphologyHookContext (bypasses WeakSets).
        const deepCtx = cloneHookCtx(sameCtx, rngSeed);
        CRESCENT_HARBOR_MODULE.postProcessMacro?.(deepCtx);
        CRESCENT_HARBOR_MODULE.postProcessBlocks?.(deepCtx);
        CRESCENT_HARBOR_MODULE.postProcessBuildings?.(deepCtx, []);

        expect(snapshotWaterFeatures(deepCtx.waterFeatures)).toEqual(waterBefore);
        expect(snapshotStreets(deepCtx.streets)).toEqual(streetsBefore);
        expect(snapshotBlocks(deepCtx.blocks)).toEqual(blocksBefore);
        expect(snapshotTrees(deepCtx.trees)).toEqual(treesBefore);
      }

      // postProcessBuildings regression: flipped open stone plaza clears stale 'lightwell',
      // and 0-building bare/lightwell park upgrades cleanly to 'kitchen_garden' (idempotent).
      const tc = HARBOR_CASES[0];
      const { layout } = buildHarborScene(tc, CRESCENT_HARBOR_MODULE);
      const regCtx = cloneHookCtx(buildHookContextFromLayout(layout, tc, 'harbor-postbld-reg'), 'harbor-postbld-reg');
      const flippedPlaza: StreetBlockZone = {
        id: 'blk-test-flipped-open-plaza',
        kind: 'plaza',
        zoneArchetype: 'slum_tenement',
        hasCourtyardGarden: false,
        voidSemantic: 'lightwell',
        polygon: [
          [5, 5],
          [18, 5],
          [18, 18],
          [5, 18],
        ],
        buildings: [],
      };
      const zeroBldPark: StreetBlockZone = {
        id: 'blk-test-zero-bld-lightwell-park',
        kind: 'park',
        hasCourtyardGarden: false,
        voidSemantic: 'lightwell',
        polygon: [
          [22, 5],
          [35, 5],
          [35, 18],
          [22, 18],
        ],
        buildings: [],
      };
      regCtx.blocks.push(flippedPlaza, zeroBldPark);

      CRESCENT_HARBOR_MODULE.postProcessBuildings?.(regCtx, []);
      expect(flippedPlaza.voidSemantic).toBeUndefined();
      expect(flippedPlaza.intentionalMacroVoid).toBeUndefined();
      expect(zeroBldPark.voidSemantic).toBe('kitchen_garden');
      expect(zeroBldPark.hasCourtyardGarden).toBe(true);

      const postSnap = snapshotBlocks(regCtx.blocks);
      CRESCENT_HARBOR_MODULE.postProcessBuildings?.(regCtx, []);
      expect(snapshotBlocks(regCtx.blocks)).toEqual(postSnap);
    },
    TEST_TIMEOUT,
  );
});
