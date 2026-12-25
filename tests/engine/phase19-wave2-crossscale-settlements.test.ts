/**
 * World Map Studio v0.2.2 — Phase 19 Wave 2 ("Cross-Scale & Settlement Fidelity") Gate 0 Contract Suite
 *
 * Shift-Left TDD Red Proof:
 *   Every single `it(...)` test case in this file encodes a quantified Wave 2 geometric,
 *   topological, or semantic contract that MUST FAIL RED on pre-Wave-2 HEAD (`dc293aa`) and
 *   turn 100% GREEN once Gate 1 lands — with ZERO edits to this file.
 *
 * Frozen Gate 1 Helper Contracts Tested Here:
 *   1. `src/engine/atlasTree.ts`:
 *      `export function refreshChildNodeBoundaryAnchors(
 *         manifest: AtlasManifest,
 *         parentDoc: MapDocumentV1,
 *         parentScene: RenderScene | null | undefined,
 *         childNodeId: string,
 *         childDoc: MapDocumentV1,
 *       ): { manifest: AtlasManifest; node?: MapNodeStub; document: MapDocumentV1; boundaryAnchors: BoundaryAnchor[]; changed?: boolean }`
 *   2. `src/generators/cityBlueprintParser.ts`:
 *      `export function parseChineseNumeral(text: string): number | undefined`
 *   3. Shared Pre-Gate-1 Optional Contract Fields:
 *      - `CityLandmarkSpec.compassHint?: 'north' | 'south' | 'east' | 'west' | 'northeast' | 'northwest' | 'southeast' | 'southwest' | 'center'`
 *      - `MapGeneratorContext.eraPreset?: EraPresetId`
 *
 * 100% generic synthetic open-source fixtures — zero private paths, zero private
 * worldbook titles/names, zero native dialogs, zero secret-shaped literals.
 */

import { describe, expect, it } from 'vitest';
import { indexWorldbookText, queryWorldbookForCity } from '../../src/adapters';
import {
  CITY_BLUEPRINT_PRESETS,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
  applyMutation,
  buildRenderScene,
  createAtlasManifest,
  generateDocument,
  generateSettlementStreetMap,
  hitTest,
  materializeChildNode,
  parseCityBlueprintPrompt,
  populateEraRuralSettlements,
  segmentsStrictlyIntersect,
  synthesizeFineUrbanBuildings,
  type MapGeneratorContext,
} from '../../src/engine';
import * as atlasTreeModule from '../../src/engine/atlasTree';
import {
  dist,
  distanceToPolyline,
  pointInPolygon,
  pointToSegmentDistance,
  polygonArea,
  polygonCentroid,
} from '../../src/engine/geometry';
import * as cityBlueprintParserModule from '../../src/generators/cityBlueprintParser';
import {
  buildAirLaneGeometry,
  buildInteractiveOverlayModel,
  filterStreetLayoutBoundaryAnchors,
  smoothRoutePolyline,
} from '../../src/renderer';
import {
  DEFAULT_COORDINATE_HEIGHT,
  DEFAULT_COORDINATE_WIDTH,
  type AtlasManifest,
  type BoundaryAnchor,
  type BoundaryAnchorEdge,
  type CityBlueprintSpec,
  type CityLandmarkSpec,
  type ContinentTemplate,
  type EraPresetId,
  type MapDocumentV1,
  type MapNodeStub,
  type RenderScene,
  type StreetBuildingFootprint,
  type StreetLayoutScene,
  type StreetSegment,
  type StreetWallRing,
  type Vec2,
} from '../../src/schema';
import { getThemeTokens } from '../../src/themes';

const TEST_TIMEOUT = 15_000;
const W = DEFAULT_COORDINATE_WIDTH; // 1600
const H = DEFAULT_COORDINATE_HEIGHT; // 1000
const CENTER: Vec2 = [W * 0.5, H * 0.5];

/* -------------------------------------------------------------------------- */
/* Forward-Compatible Gate 1 Contract Helper Types                            */
/* -------------------------------------------------------------------------- */

type CompassHint =
  | 'north'
  | 'south'
  | 'east'
  | 'west'
  | 'northeast'
  | 'northwest'
  | 'southeast'
  | 'southwest'
  | 'center';

type LandmarkSpecWithCompass = CityLandmarkSpec & {
  compassHint?: CompassHint;
};

type MapGeneratorContextWithEra = MapGeneratorContext & {
  eraPreset?: EraPresetId;
};

interface RefreshChildNodeBoundaryAnchorsResult {
  manifest: AtlasManifest;
  node?: MapNodeStub;
  document: MapDocumentV1;
  boundaryAnchors: BoundaryAnchor[];
  changed?: boolean;
}

type RefreshChildNodeBoundaryAnchorsFn = (
  manifest: AtlasManifest,
  parentDoc: MapDocumentV1,
  parentScene: RenderScene | null | undefined,
  childNodeId: string,
  childDoc: MapDocumentV1,
) => RefreshChildNodeBoundaryAnchorsResult;

type ParseChineseNumeralFn = (text: string) => number | undefined;

/* -------------------------------------------------------------------------- */
/* Pure Geometric & Cartographic Audit Helpers                                */
/* -------------------------------------------------------------------------- */

function openRing(ring: readonly Vec2[]): Vec2[] {
  const n = ring.length;
  if (n > 1) {
    const first = ring[0];
    const last = ring[n - 1];
    if (Math.abs(first[0] - last[0]) < 1e-6 && Math.abs(first[1] - last[1]) < 1e-6) {
      return ring.slice(0, n - 1);
    }
  }
  return ring.slice();
}

function angularDiffDeg(aRad: number, bRad: number): number {
  let diff = Math.abs(aRad - bRad) % (Math.PI * 2);
  if (diff > Math.PI) diff = Math.PI * 2 - diff;
  return (diff * 180) / Math.PI;
}

function polylineLength(pts: readonly Vec2[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += dist(pts[i - 1], pts[i]);
  }
  return total;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function getStreetLayout(doc: MapDocumentV1): StreetLayoutScene {
  const raw = doc.extensions?.[STREET_LAYOUT_EXTENSION_KEY];
  if (!raw || typeof raw !== 'object') {
    throw new Error('Document is missing wms.streetLayout extension');
  }
  return raw as unknown as StreetLayoutScene;
}

function getAllWalls(layout: StreetLayoutScene): StreetWallRing[] {
  if (layout.walls && layout.walls.length > 0) return layout.walls;
  if (layout.wall) return [layout.wall];
  return [];
}

function polyBoundaryDistance(pt: Vec2, ring: readonly Vec2[]): number {
  const open = openRing(ring);
  if (open.length < 2) return Infinity;
  let best = Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % open.length];
    const d = pointToSegmentDistance(pt, a, b);
    if (d < best) best = d;
  }
  return best;
}

function pointToPolyDistance(pt: Vec2, ring: readonly Vec2[]): number {
  const open = openRing(ring);
  if (open.length < 3) return Infinity;
  if (pointInPolygon(pt, open)) return 0;
  return polyBoundaryDistance(pt, open);
}

function segmentToSegmentDistance(a1: Vec2, a2: Vec2, b1: Vec2, b2: Vec2): number {
  if (segmentsStrictlyIntersect(a1, a2, b1, b2)) return 0;
  return Math.min(
    pointToSegmentDistance(a1, b1, b2),
    pointToSegmentDistance(a2, b1, b2),
    pointToSegmentDistance(b1, a1, a2),
    pointToSegmentDistance(b2, a1, a2),
  );
}

function polyToSegmentDistance(poly: readonly Vec2[], s1: Vec2, s2: Vec2): number {
  const open = openRing(poly);
  if (open.length < 3) return Infinity;
  if (pointInPolygon(s1, open) || pointInPolygon(s2, open)) return 0;
  const mid: Vec2 = [(s1[0] + s2[0]) * 0.5, (s1[1] + s2[1]) * 0.5];
  if (pointInPolygon(mid, open)) return 0;
  let best = Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const e1 = open[i];
    const e2 = open[(i + 1) % open.length];
    const d = segmentToSegmentDistance(e1, e2, s1, s2);
    if (d < best) best = d;
    if (best === 0) return 0;
  }
  return best;
}

function countBuildingsOverlappingStreetRibbons(
  buildings: readonly StreetBuildingFootprint[],
  streets: readonly StreetSegment[],
  toleranceSlack = 0.15,
): number {
  const groundStreets = streets.filter((s) => !s.elevated && s.points.length >= 2);
  let overlaps = 0;
  for (const b of buildings) {
    const poly = openRing(b.polygon);
    if (poly.length < 3) continue;
    let bMinX = Infinity;
    let bMinY = Infinity;
    let bMaxX = -Infinity;
    let bMaxY = -Infinity;
    for (const p of poly) {
      if (p[0] < bMinX) bMinX = p[0];
      if (p[1] < bMinY) bMinY = p[1];
      if (p[0] > bMaxX) bMaxX = p[0];
      if (p[1] > bMaxY) bMaxY = p[1];
    }
    let hit = false;
    for (let si = 0; si < groundStreets.length && !hit; si += 1) {
      const st = groundStreets[si];
      const halfW = Math.max(0.5, st.width * 0.5 - toleranceSlack);
      for (let k = 1; k < st.points.length; k += 1) {
        const a = st.points[k - 1];
        const bPt = st.points[k];
        if (
          Math.max(a[0], bPt[0]) + halfW < bMinX ||
          Math.min(a[0], bPt[0]) - halfW > bMaxX ||
          Math.max(a[1], bPt[1]) + halfW < bMinY ||
          Math.min(a[1], bPt[1]) - halfW > bMaxY
        ) {
          continue;
        }
        if (polyToSegmentDistance(poly, a, bPt) < halfW) {
          hit = true;
          break;
        }
      }
    }
    if (hit) overlaps += 1;
  }
  return overlaps;
}

function insetRingTowardCentroid(ring: readonly Vec2[], insetUnits: number): Vec2[] {
  const open = openRing(ring);
  if (open.length < 3) return open;
  const c = polygonCentroid(open);
  return open.map((p): Vec2 => {
    const dx = p[0] - c[0];
    const dy = p[1] - c[1];
    const len = Math.hypot(dx, dy);
    if (len <= insetUnits + 1) return [c[0], c[1]];
    const scale = (len - insetUnits) / len;
    return [c[0] + dx * scale, c[1] + dy * scale];
  });
}

function meanRingRadius(ring: readonly Vec2[]): number {
  const open = openRing(ring);
  if (open.length < 3) return 0;
  const c = polygonCentroid(open);
  let sum = 0;
  for (const p of open) sum += dist(p, c);
  return sum / open.length;
}

function samplePolylineInteriorPoints(
  pts: readonly Vec2[],
  stepUnits: number,
  endpointTrimUnits: number,
): Vec2[] {
  const total = polylineLength(pts);
  if (total <= endpointTrimUnits * 2 + 1) return [];
  const samples: Vec2[] = [];
  let acc = 0;
  let nextTarget = endpointTrimUnits;
  const maxTarget = total - endpointTrimUnits;

  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const segLen = dist(a, b);
    if (segLen < 1e-6) continue;
    while (nextTarget <= acc + segLen && nextTarget <= maxTarget) {
      const t = (nextTarget - acc) / segLen;
      samples.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      nextTarget += stepUnits;
    }
    acc += segLen;
  }
  return samples;
}

function segmentIntersectionPoint(a1: Vec2, a2: Vec2, b1: Vec2, b2: Vec2): Vec2 | null {
  const rx = a2[0] - a1[0];
  const ry = a2[1] - a1[1];
  const sx = b2[0] - b1[0];
  const sy = b2[1] - b1[1];
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) < 1e-10) return null;
  const t = ((b1[0] - a1[0]) * sy - (b1[1] - a1[1]) * sx) / denom;
  if (!Number.isFinite(t)) return null;
  return [a1[0] + t * rx, a1[1] + t * ry];
}

function countPostSmoothOpenCrossings(
  routes: ReadonlyArray<{
    id: string;
    fromId?: string | null;
    toId?: string | null;
    smoothed: Vec2[];
  }>,
  sharedExemptRadius = 24,
): string[] {
  const crossings: string[] = [];
  for (let i = 0; i < routes.length; i += 1) {
    const rA = routes[i];
    const wA = rA.smoothed;
    if (wA.length < 2) continue;
    const aStart = wA[0];
    const aEnd = wA[wA.length - 1];

    for (let j = i + 1; j < routes.length; j += 1) {
      const rB = routes[j];
      const wB = rB.smoothed;
      if (wB.length < 2) continue;
      const bStart = wB[0];
      const bEnd = wB[wB.length - 1];

      const sharedAnchors: Vec2[] = [];
      if (
        (rA.fromId && (rA.fromId === rB.fromId || rA.fromId === rB.toId)) ||
        dist(aStart, bStart) <= 28 ||
        dist(aStart, bEnd) <= 28
      ) {
        sharedAnchors.push(aStart);
      }
      if (
        (rA.toId && (rA.toId === rB.fromId || rA.toId === rB.toId)) ||
        dist(aEnd, bStart) <= 28 ||
        dist(aEnd, bEnd) <= 28
      ) {
        sharedAnchors.push(aEnd);
      }

      let hit = false;
      for (let sa = 1; sa < wA.length && !hit; sa += 1) {
        for (let sb = 1; sb < wB.length; sb += 1) {
          if (!segmentsStrictlyIntersect(wA[sa - 1], wA[sa], wB[sb - 1], wB[sb])) {
            continue;
          }
          const ix = segmentIntersectionPoint(wA[sa - 1], wA[sa], wB[sb - 1], wB[sb]);
          if (ix && sharedAnchors.some((sh) => dist(ix, sh) <= sharedExemptRadius)) {
            continue;
          }
          crossings.push(
            `${rA.id} × ${rB.id} @(${ix ? `${ix[0].toFixed(1)},${ix[1].toFixed(1)}` : '?'})`,
          );
          hit = true;
          break;
        }
      }
    }
  }
  return crossings;
}

function buildCoastalAnchors(
  edge: BoundaryAnchorEdge,
  width = W,
  height = H,
): { coastAngleRad: number; anchors: BoundaryAnchor[] } {
  const edgeSpec: Record<
    BoundaryAnchorEdge,
    {
      angleRad: number;
      coastPos: Vec2;
      seaPos: Vec2;
      oppEdge: BoundaryAnchorEdge;
      oppAngleRad: number;
      oppPos: Vec2;
    }
  > = {
    north: {
      angleRad: -Math.PI * 0.5,
      coastPos: [width * 0.5, 0],
      seaPos: [width * 0.58, 0],
      oppEdge: 'south',
      oppAngleRad: Math.PI * 0.5,
      oppPos: [width * 0.5, height],
    },
    east: {
      angleRad: 0,
      coastPos: [width, height * 0.5],
      seaPos: [width, height * 0.58],
      oppEdge: 'west',
      oppAngleRad: Math.PI,
      oppPos: [0, height * 0.5],
    },
    south: {
      angleRad: Math.PI * 0.5,
      coastPos: [width * 0.5, height],
      seaPos: [width * 0.58, height],
      oppEdge: 'north',
      oppAngleRad: -Math.PI * 0.5,
      oppPos: [width * 0.5, 0],
    },
    west: {
      angleRad: Math.PI,
      coastPos: [0, height * 0.5],
      seaPos: [0, height * 0.58],
      oppEdge: 'east',
      oppAngleRad: 0,
      oppPos: [width, height * 0.5],
    },
  };

  const s = edgeSpec[edge];
  return {
    coastAngleRad: s.angleRad,
    anchors: [
      {
        id: `ba_coast_${edge}`,
        edge,
        edgeOffset: 0.5,
        position: s.coastPos,
        angleRad: s.angleRad,
        kind: 'coastline',
        label: `⚓ ${edge}海岸边界`,
      },
      {
        id: `ba_sea_${edge}`,
        edge,
        edgeOffset: 0.58,
        position: s.seaPos,
        angleRad: s.angleRad,
        kind: 'sea_lane',
        label: `⚓ ${edge}远洋航线`,
        targetName: '远海商港',
      },
      {
        id: `ba_road_${s.oppEdge}`,
        edge: s.oppEdge,
        edgeOffset: 0.5,
        position: s.oppPos,
        angleRad: s.oppAngleRad,
        kind: 'road',
        label: `→ ${s.oppEdge}内陆官道`,
        targetName: '内陆重镇',
      },
    ],
  };
}

function buildPresetCity(presetId: string): {
  doc: MapDocumentV1;
  layout: StreetLayoutScene;
} {
  const preset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === presetId);
  if (!preset) {
    throw new Error(`Missing built-in city preset "${presetId}"`);
  }
  const doc = generateSettlementStreetMap({
    seed: `wave2-gate0::${presetId}`,
    title: preset.blueprint.title ?? preset.name,
    scaleKind: 'settlement',
    settlementKind: preset.blueprint.settlementKind ?? 'capital',
    cityBlueprint: preset.blueprint,
  });
  return { doc, layout: getStreetLayout(doc) };
}

/**
 * Counts distinct vehicular street-to-street junctions meeting at an acute angle (< 35°)
 * within `<= 2.5u` across the ground street network (`arterial | street | alley | passage`).
 */
function countAcuteStreetJunctions(
  streets: readonly StreetSegment[],
  acuteThresholdDeg = 35,
): number {
  const vehicular = streets.filter(
    (st) =>
      !st.elevated &&
      st.points.length >= 2 &&
      (st.kind === 'arterial' ||
        st.kind === 'street' ||
        st.kind === 'alley' ||
        st.kind === 'passage'),
  );
  const cosLimit = Math.cos((acuteThresholdDeg * Math.PI) / 180);

  interface SegRec {
    stId: string;
    a: Vec2;
    b: Vec2;
    ux: number;
    uy: number;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  }

  const segs: SegRec[] = [];
  const CELL = 24;
  const grid = new Map<string, number[]>();

  for (const st of vehicular) {
    for (let i = 1; i < st.points.length; i += 1) {
      const a = st.points[i - 1];
      const b = st.points[i];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 1.5) continue;
      const rec: SegRec = {
        stId: st.id,
        a,
        b,
        ux: (b[0] - a[0]) / len,
        uy: (b[1] - a[1]) / len,
        minX: Math.min(a[0], b[0]) - 3,
        minY: Math.min(a[1], b[1]) - 3,
        maxX: Math.max(a[0], b[0]) + 3,
        maxY: Math.max(a[1], b[1]) + 3,
      };
      const idx = segs.length;
      segs.push(rec);
      for (let gx = Math.floor(rec.minX / CELL); gx <= Math.floor(rec.maxX / CELL); gx += 1) {
        for (let gy = Math.floor(rec.minY / CELL); gy <= Math.floor(rec.maxY / CELL); gy += 1) {
          const k = `${gx},${gy}`;
          const bucket = grid.get(k);
          if (bucket) bucket.push(idx);
          else grid.set(k, [idx]);
        }
      }
    }
  }

  const countedPairs = new Set<string>();
  let acuteCount = 0;

  for (let i = 0; i < segs.length; i += 1) {
    const s1 = segs[i];
    const seen = new Set<number>();
    for (let gx = Math.floor(s1.minX / CELL); gx <= Math.floor(s1.maxX / CELL); gx += 1) {
      for (let gy = Math.floor(s1.minY / CELL); gy <= Math.floor(s1.maxY / CELL); gy += 1) {
        const bucket = grid.get(`${gx},${gy}`);
        if (!bucket) continue;
        for (const j of bucket) {
          if (j <= i || seen.has(j)) continue;
          seen.add(j);
          const s2 = segs[j];
          if (s1.stId === s2.stId) continue;
          if (
            s1.maxX < s2.minX ||
            s2.maxX < s1.minX ||
            s1.maxY < s2.minY ||
            s2.maxY < s1.minY
          ) {
            continue;
          }
          const d = segmentToSegmentDistance(s1.a, s1.b, s2.a, s2.b);
          if (d > 2.5) continue;

          const dotAbs = Math.abs(s1.ux * s2.ux + s1.uy * s2.uy);
          // Exclude nearly-collinear continuations (< 4° off parallel) where two streets join straight on
          if (dotAbs > Math.cos((4 * Math.PI) / 180)) continue;
          if (dotAbs > cosLimit) {
            const pairKey = s1.stId < s2.stId ? `${s1.stId}::${s2.stId}` : `${s2.stId}::${s1.stId}`;
            if (!countedPairs.has(pairKey)) {
              countedPairs.add(pairKey);
              acuteCount += 1;
            }
          }
        }
      }
    }
  }
  return acuteCount;
}

/* -------------------------------------------------------------------------- */
/* Wave 2 Contract Test Suite (12 Crisp Deterministic Contracts)              */
/* -------------------------------------------------------------------------- */

describe('Phase 19 Wave 2 — Cross-Scale & Settlement Fidelity Contracts (Gate 0)', () => {
  it(
    '[ROUTE-P0-1a] aligns coastal harbor ocean orientation within <= 25 deg across all 4 cardinal directions for ports AND coastal capitals with zero dry-land harbor gates',
    () => {
      const cases: Array<{
        settlementKind: 'port' | 'capital';
        edge: BoundaryAnchorEdge;
      }> = [
        { settlementKind: 'port', edge: 'north' },
        { settlementKind: 'port', edge: 'east' },
        { settlementKind: 'port', edge: 'south' },
        { settlementKind: 'port', edge: 'west' },
        { settlementKind: 'capital', edge: 'north' },
        { settlementKind: 'capital', edge: 'east' },
      ];

      const failures: string[] = [];

      for (const tc of cases) {
        const { coastAngleRad, anchors } = buildCoastalAnchors(tc.edge, W, H);
        const doc = generateSettlementStreetMap({
          seed: `w2-coast-${tc.settlementKind}-${tc.edge}`,
          title: `${tc.edge}海岸${tc.settlementKind}`,
          settlementKind: tc.settlementKind,
          scaleKind: 'settlement',
          boundaryAnchors: anchors,
        });
        const layout = getStreetLayout(doc);
        const harbor = layout.waterFeatures.find((wf) => wf.kind === 'harbor');
        if (!harbor || harbor.polygon.length < 3) {
          failures.push(
            `${tc.settlementKind}(${tc.edge}): missing coastal harbor waterFeature (got [${layout.waterFeatures.map((w) => w.kind).join(', ')}])`,
          );
          continue;
        }

        const centroid = polygonCentroid(openRing(harbor.polygon));
        const actualAngle = Math.atan2(centroid[1] - CENTER[1], centroid[0] - CENTER[0]);
        const errDeg = angularDiffDeg(actualAngle, coastAngleRad);
        if (errDeg > 25) {
          failures.push(
            `${tc.settlementKind}(${tc.edge}): harbor centroid (${centroid[0].toFixed(1)}, ${centroid[1].toFixed(1)}) bearing err=${errDeg.toFixed(1)}° > 25°`,
          );
        }

        const harborGates = getAllWalls(layout)
          .flatMap((w) => w.gates)
          .filter((g) => g.kind === 'harbor_gate');
        for (const hg of harborGates) {
          const gateAngle = Math.atan2(hg.position[1] - CENTER[1], hg.position[0] - CENTER[0]);
          const gateErr = angularDiffDeg(gateAngle, coastAngleRad);
          const distToSea = pointToPolyDistance(hg.position, harbor.polygon);
          if (gateErr > 70 || distToSea > 45) {
            failures.push(
              `${tc.settlementKind}(${tc.edge}): dry-land harbor_gate "${hg.id}" err=${gateErr.toFixed(1)}°, distToHarbor=${distToSea.toFixed(1)}u`,
            );
          }
        }
      }

      expect(failures, failures.join('\n')).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    '[ROUTE-P0-1b] aligns through-river upstream/downstream bearings within <= 20 deg and connects village streets within <= 4u of parent road anchors',
    () => {
      // Part A: Explicit non-horizontal through-river anchors (NW->SE and N->S)
      const riverScenarios: Array<{
        label: string;
        up: BoundaryAnchor;
        down: BoundaryAnchor;
      }> = [
        {
          label: 'NW->SE',
          up: {
            id: 'ba_riv_nw',
            edge: 'north',
            edgeOffset: 300 / W,
            position: [300, 0],
            angleRad: (-3 * Math.PI) / 4,
            kind: 'river',
            label: '↑ 北岸上游河道',
          },
          down: {
            id: 'ba_riv_se',
            edge: 'south',
            edgeOffset: 1300 / W,
            position: [1300, H],
            angleRad: Math.PI / 4,
            kind: 'river',
            label: '↓ 南岸下游河道',
          },
        },
        {
          label: 'N->S',
          up: {
            id: 'ba_riv_n',
            edge: 'north',
            edgeOffset: 0.5,
            position: [W * 0.5, 0],
            angleRad: -Math.PI * 0.5,
            kind: 'river',
            label: '↑ 北岸上游河道',
          },
          down: {
            id: 'ba_riv_s',
            edge: 'south',
            edgeOffset: 0.5,
            position: [W * 0.5, H],
            angleRad: Math.PI * 0.5,
            kind: 'river',
            label: '↓ 南岸下游河道',
          },
        },
      ];

      const failures: string[] = [];
      for (const sc of riverScenarios) {
        const doc = generateSettlementStreetMap({
          seed: `w2-river-align-${sc.label}`,
          title: `跨河城(${sc.label})`,
          settlementKind: 'city',
          scaleKind: 'settlement',
          boundaryAnchors: [sc.up, sc.down],
        });
        const layout = getStreetLayout(doc);
        const river = layout.waterFeatures.find(
          (wf) => wf.kind === 'river' && wf.centerline && wf.centerline.length >= 4,
        );
        if (!river || !river.centerline) {
          failures.push(`river(${sc.label}): missing river waterFeature with centerline`);
          continue;
        }
        const cl = river.centerline;
        const startAng = Math.atan2(cl[0][1] - CENTER[1], cl[0][0] - CENTER[0]);
        const endAng = Math.atan2(
          cl[cl.length - 1][1] - CENTER[1],
          cl[cl.length - 1][0] - CENTER[0],
        );

        const fwdErr = Math.max(
          angularDiffDeg(startAng, sc.up.angleRad),
          angularDiffDeg(endAng, sc.down.angleRad),
        );
        const revErr = Math.max(
          angularDiffDeg(startAng, sc.down.angleRad),
          angularDiffDeg(endAng, sc.up.angleRad),
        );
        const bestErr = Math.min(fwdErr, revErr);
        if (bestErr > 20) {
          failures.push(
            `river(${sc.label}): centerline endpoint bearing mismatch ${bestErr.toFixed(1)}° > 20°`,
          );
        }
      }

      // Part B: Village honors explicit parent road anchors (<= 4u)
      const villageRoadAnchors: BoundaryAnchor[] = [
        {
          id: 'ba_vil_w',
          edge: 'west',
          edgeOffset: 0.34,
          position: [0, H * 0.34],
          angleRad: Math.PI,
          kind: 'road',
          label: '← 西村官道',
          targetName: '西岭镇',
        },
        {
          id: 'ba_vil_e',
          edge: 'east',
          edgeOffset: 0.68,
          position: [W, H * 0.68],
          angleRad: 0,
          kind: 'road',
          label: '→ 东村官道',
          targetName: '东原城',
        },
        {
          id: 'ba_vil_n',
          edge: 'north',
          edgeOffset: 0.62,
          position: [W * 0.62, 0],
          angleRad: -Math.PI * 0.5,
          kind: 'road',
          label: '↑ 北村乡道',
          targetName: '北溪堡',
        },
      ];
      const villageDoc = generateSettlementStreetMap({
        seed: 'w2-village-road-anchors',
        title: '三岔溪村',
        settlementKind: 'village',
        scaleKind: 'settlement',
        boundaryAnchors: villageRoadAnchors,
      });
      const villageLayout = getStreetLayout(villageDoc);
      for (const anchor of villageRoadAnchors) {
        let bestEndDist = Infinity;
        for (const st of villageLayout.streets) {
          if (st.points.length < 2) continue;
          const d0 = dist(st.points[0], anchor.position);
          const d1 = dist(st.points[st.points.length - 1], anchor.position);
          bestEndDist = Math.min(bestEndDist, d0, d1);
        }
        if (bestEndDist > 4.0) {
          failures.push(
            `village anchor ${anchor.id} @(${anchor.position[0]},${anchor.position[1]}): nearest street endpoint is ${bestEndDist.toFixed(1)}u > 4u`,
          );
        }
      }

      expect(failures, failures.join('\n')).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    '[CITY-P0-1a] de-toys town & village archetypes with realistic building counts, floor areas, market plaza, organic farms, curved roads, and 0 road collisions',
    () => {
      // 1. Town archetype
      const failures: string[] = [];
      const townDoc = generateSettlementStreetMap({
        seed: 'w2-archetype-town-01',
        title: '橡木溪镇',
        settlementKind: 'town',
        scaleKind: 'settlement',
      });
      const townLayout = getStreetLayout(townDoc);
      const townSynth = synthesizeFineUrbanBuildings(townLayout);
      const townMpu =
        townLayout.metersPerUnit ?? townDoc.coordinateSystem.scale.unitsPerLogicalUnit;
      const townAreasM2 = townSynth.buildings.map(
        (b) => polygonArea(openRing(b.polygon)) * townMpu * townMpu,
      );
      const townMedianM2 = median(townAreasM2);
      const townRoadOverlaps = countBuildingsOverlappingStreetRibbons(
        townSynth.buildings,
        townLayout.streets,
      );

      if (townSynth.urbanCount < 180 || townSynth.urbanCount > 600) {
        failures.push(`town urban building count must be in [180, 600], got ${townSynth.urbanCount}`);
      }
      if (townMedianM2 < 60 || townMedianM2 > 240) {
        failures.push(
          `town median building area must be in [60, 240] m², got ${townMedianM2.toFixed(1)} m²`,
        );
      }
      if (townRoadOverlaps > 0) {
        failures.push(`town has ${townRoadOverlaps} building(s) overlapping street ribbons (expected 0)`);
      }
      if (!townLayout.blocks.some((b) => b.kind === 'plaza')) {
        failures.push('town must include >= 1 market plaza block (blocks.some(b => b.kind === "plaza"))');
      }

      // 2. Village archetype
      const villageDoc = generateSettlementStreetMap({
        seed: 'w2-archetype-village-01',
        title: '青穗村',
        settlementKind: 'village',
        scaleKind: 'settlement',
      });
      const villageLayout = getStreetLayout(villageDoc);
      const villageSynth = synthesizeFineUrbanBuildings(villageLayout);
      const villageRoadOverlaps = countBuildingsOverlappingStreetRibbons(
        villageSynth.buildings,
        villageLayout.streets,
      );

      if (villageSynth.buildings.length < 35 || villageSynth.buildings.length > 110) {
        failures.push(
          `village building count must be in [35, 110], got ${villageSynth.buildings.length}`,
        );
      }
      if (villageRoadOverlaps > 0) {
        failures.push(`village has ${villageRoadOverlaps} building(s) colliding with roads (expected 0)`);
      }

      const curvedRoadCount = villageLayout.streets.filter((st) => {
        if (st.points.length < 4) return false;
        const start = st.points[0];
        const end = st.points[st.points.length - 1];
        let maxDev = 0;
        for (let i = 1; i < st.points.length - 1; i += 1) {
          maxDev = Math.max(maxDev, pointToSegmentDistance(st.points[i], start, end));
        }
        return maxDev >= 5;
      }).length;
      if (curvedRoadCount < 1) {
        failures.push('village must have >= 1 curved organic country road (points >= 4, deviation >= 5u)');
      }

      const villageFarms = [
        ...villageLayout.blocks,
        ...(villageLayout.suburbZones ?? []),
      ].filter((b) => b.kind === 'farm');
      if (villageFarms.length < 4) {
        failures.push(`village must have >= 4 organic farmland polygons, got ${villageFarms.length}`);
      } else {
        const farmVertexCounts = villageFarms.map((f) => openRing(f.polygon).length);
        const farmAreas = villageFarms.map((f) => polygonArea(openRing(f.polygon)));
        const allUniformPentagons =
          villageFarms.length === 10 && farmVertexCounts.every((vc) => vc === 5);
        if (allUniformPentagons) {
          failures.push('village farmland must NOT be 10 identical radial pentagons');
        }
        const areaRatio = Math.max(...farmAreas) / Math.max(1e-3, Math.min(...farmAreas));
        if (areaRatio < 1.4) {
          failures.push(
            `village farmland polygons must show organic area variation (>= 1.4x), got ${areaRatio.toFixed(2)}x`,
          );
        }
      }

      expect(failures, failures.join('\n')).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    '[CITY-P0-1b & CITY-P1-4] de-toys airport, ruin, and dry inland fortress archetypes with dedicated realistic morphology and zero misnomers',
    () => {
      const failures: string[] = [];

      // 1. Airport archetype
      const airportDoc = generateSettlementStreetMap({
        seed: 'w2-archetype-airport-01',
        title: '银翼国际空港',
        settlementKind: 'airport',
        scaleKind: 'settlement',
      });
      const airportLayout = getStreetLayout(airportDoc);
      const airportMpu =
        airportLayout.metersPerUnit ?? airportDoc.coordinateSystem.scale.unitsPerLogicalUnit;
      const runways = airportLayout.streets.filter((st) => {
        if (st.points.length < 2) return false;
        const lenU = polylineLength(st.points);
        const chordU = dist(st.points[0], st.points[st.points.length - 1]);
        const straightness = lenU > 0 ? chordU / lenU : 0;
        return straightness >= 0.98 && lenU * airportMpu >= 450 && st.width * airportMpu >= 28;
      });
      const airportFarms = [
        ...airportLayout.blocks,
        ...(airportLayout.suburbZones ?? []),
      ].filter((b) => b.kind === 'farm');

      if (runways.length < 1) {
        failures.push('airport: missing straight hardened runway (>= 450m long, >= 28m wide)');
      }
      if (airportLayout.streets.length < 3) {
        failures.push(
          `airport: expected >= 3 streets (runway + taxiway + access road), got ${airportLayout.streets.length}`,
        );
      }
      if (!(airportLayout.landmarks ?? []).some((lm) => lm.category === 'station')) {
        failures.push('airport: missing terminal landmark (category === "station")');
      }
      if (!airportLayout.blocks.some((b) => b.kind === 'plaza')) {
        failures.push('airport: missing apron plaza block (kind === "plaza")');
      }
      if (airportFarms.length > 0) {
        failures.push(`airport: has ${airportFarms.length} medieval farmland block(s) (expected 0)`);
      }

      // 2. Ruin archetype
      const ruinDoc = generateSettlementStreetMap({
        seed: 'w2-archetype-ruin-01',
        title: '灰石古遗迹',
        settlementKind: 'ruin',
        scaleKind: 'settlement',
      });
      const ruinLayout = getStreetLayout(ruinDoc);
      const ruinWalls = getAllWalls(ruinLayout);
      const hasBrokenSegmentedWall = ruinWalls.some(
        (w) => Array.isArray(w.segments) && w.segments.length >= 2,
      );
      const ruinFarms = [
        ...ruinLayout.blocks,
        ...(ruinLayout.suburbZones ?? []),
      ].filter((b) => b.kind === 'farm');
      const ruinPrimarySettlement =
        ruinDoc.layers.settlements.find((s) => s.id === 'center-settlement') ??
        ruinDoc.layers.settlements[0];

      if (!hasBrokenSegmentedWall) {
        failures.push('ruin: missing broken/segmented defensive wall fragments (wall.segments.length >= 2)');
      }
      if (ruinFarms.length > 0) {
        failures.push(`ruin: has ${ruinFarms.length} active cultivated farm polygon(s) (expected 0)`);
      }
      if (ruinPrimarySettlement?.population !== 0) {
        failures.push(
          `ruin: default population expected 0, got ${String(ruinPrimarySettlement?.population)}`,
        );
      }

      // 3. Dry inland fortress archetype
      const fortressDoc = generateSettlementStreetMap({
        seed: 'w2-archetype-fortress-01',
        title: '黑岩关要塞',
        settlementKind: 'fortress',
        scaleKind: 'settlement',
      });
      const fortressLayout = getStreetLayout(fortressDoc);
      const fortressWalls = getAllWalls(fortressLayout);

      if (
        !fortressWalls.some(
          (w) => w.hasMoat === true && Array.isArray(w.moatOuterRing) && w.moatOuterRing.length >= 4,
        )
      ) {
        failures.push('fortress: missing defensive wall with moat (hasMoat + moatOuterRing)');
      }
      if (!fortressWalls.some((w) => Array.isArray(w.bastions) && w.bastions.length >= 4)) {
        failures.push('fortress: missing defensive bastions (>= 4)');
      }
      if (!(fortressLayout.landmarks ?? []).some((lm) => lm.category === 'guardhouse')) {
        failures.push('fortress: missing barracks/barbican guardhouse landmark (category === "guardhouse")');
      }
      const fortressVillas = fortressLayout.blocks.filter((b) => b.zoneArchetype === 'noble_wealthy').length;
      if (fortressVillas > 0) {
        failures.push(`fortress: has ${fortressVillas} noble_wealthy villa block(s) (expected 0)`);
      }

      const misnomerLabels = [
        ...(fortressLayout.districtLabels ?? []).map((d) => d.name),
        ...(fortressLayout.landmarks ?? []).map((l) => l.name),
      ].filter((nm) => /河畔|港务|临海/.test(nm));
      if (misnomerLabels.length > 0) {
        failures.push(
          `fortress: dry inland fortress has river/harbor misnomer label(s): [${misnomerLabels.join(', ')}]`,
        );
      }

      expect(failures, failures.join('\n')).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    '[CITY-P0-2 & CITY-P2-1] reaches canvas edge anchors (<= 2u) for unwalled cities (wallRings: 0) & ports, and builds genuine bridged urban blocks on river_island',
    () => {
      // Part A: Unwalled open city (wallRings: 0) with 3 overland road anchors
      const openRoadAnchors: BoundaryAnchor[] = [
        {
          id: 'ba_open_n',
          edge: 'north',
          edgeOffset: 0.48,
          position: [W * 0.48, 0],
          angleRad: -Math.PI * 0.5,
          kind: 'road',
          label: '↑ 北向大道',
        },
        {
          id: 'ba_open_e',
          edge: 'east',
          edgeOffset: 0.54,
          position: [W, H * 0.54],
          angleRad: 0,
          kind: 'road',
          label: '→ 东向大道',
        },
        {
          id: 'ba_open_w',
          edge: 'west',
          edgeOffset: 0.46,
          position: [0, H * 0.46],
          angleRad: Math.PI,
          kind: 'road',
          label: '← 西向大道',
        },
      ];
      const openBlueprint: CityBlueprintSpec = {
        title: '自由平原城',
        settlementKind: 'city',
        stackMode: 'single',
        wallRings: 0,
        waterFeatureMode: 'none',
        cityScale: 'grand_city',
        tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F', shortCode: '1F', radiusRatio: 1.0 }],
        landmarks: [],
        namedStreets: [],
      };
      const openDoc = generateSettlementStreetMap({
        seed: 'w2-open-unwalled-01',
        title: '自由平原城',
        settlementKind: 'city',
        scaleKind: 'settlement',
        cityBlueprint: openBlueprint,
        boundaryAnchors: openRoadAnchors,
      });
      const openLayout = getStreetLayout(openDoc);

      // Part B: Default port with south coastline + 2 overland road anchors
      const portRoadAnchors: BoundaryAnchor[] = [
        {
          id: 'ba_port_n',
          edge: 'north',
          edgeOffset: 0.52,
          position: [W * 0.52, 0],
          angleRad: -Math.PI * 0.5,
          kind: 'road',
          label: '↑ 北陆商道',
        },
        {
          id: 'ba_port_w',
          edge: 'west',
          edgeOffset: 0.32,
          position: [0, H * 0.32],
          angleRad: Math.PI,
          kind: 'road',
          label: '← 西陆官道',
        },
      ];
      const portDoc = generateSettlementStreetMap({
        seed: 'w2-port-edge-anchors-01',
        title: '白帆海港',
        settlementKind: 'port',
        scaleKind: 'settlement',
        boundaryAnchors: [
          {
            id: 'ba_port_coast_s',
            edge: 'south',
            edgeOffset: 0.5,
            position: [W * 0.5, H],
            angleRad: Math.PI * 0.5,
            kind: 'coastline',
            label: '⚓ 南岸海湾',
          },
          ...portRoadAnchors,
        ],
      });
      const portLayout = getStreetLayout(portDoc);

      const edgeFailures: string[] = [];
      for (const [label, layout, anchors] of [
        ['wallRings:0 open city', openLayout, openRoadAnchors],
        ['default port', portLayout, portRoadAnchors],
      ] as const) {
        const arterialCount = layout.streets.filter((s) => s.kind === 'arterial').length;
        if (arterialCount < 2) {
          edgeFailures.push(`${label}: expected >= 2 L1 arterial streets, got ${arterialCount}`);
        }
        for (const anchor of anchors) {
          let bestDist = Infinity;
          for (const st of layout.streets) {
            if (st.points.length < 2) continue;
            bestDist = Math.min(
              bestDist,
              dist(st.points[0], anchor.position),
              dist(st.points[st.points.length - 1], anchor.position),
            );
          }
          if (bestDist > 2.0) {
            edgeFailures.push(
              `${label} anchor ${anchor.id} @(${anchor.position[0]},${anchor.position[1]}): nearest street endpoint is ${bestDist.toFixed(1)}u > 2u`,
            );
          }
        }
      }
      const failures: string[] = [...edgeFailures];

      // Part C: river_island generates real dry urban block(s) enclosed between split channels + bridges
      const islandBlueprint: CityBlueprintSpec = {
        title: '双江洲城',
        settlementKind: 'city',
        stackMode: 'single',
        wallRings: 1,
        waterFeatureMode: 'river_island',
        cityScale: 'grand_city',
        tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F', shortCode: '1F', radiusRatio: 1.0 }],
        landmarks: [],
        namedStreets: [],
      };
      const islandDoc = generateSettlementStreetMap({
        seed: 'w2-river-island-01',
        title: '双江洲城',
        settlementKind: 'city',
        scaleKind: 'settlement',
        cityBlueprint: islandBlueprint,
      });
      const islandLayout = getStreetLayout(islandDoc);
      const riverWfs = islandLayout.waterFeatures.filter(
        (wf) => wf.kind === 'river' && wf.polygon.length >= 3,
      );
      if (riverWfs.length < 1) {
        failures.push('river_island: missing river water feature(s)');
      }

      const inAnyRiver = (pt: Vec2): boolean =>
        riverWfs.some((wf) => pointInPolygon(pt, openRing(wf.polygon)));

      const rayHitRiverIndex = (origin: Vec2, dx: number, dy: number, maxRange = 140): number => {
        for (let r = 3; r <= maxRange; r += 3) {
          const pt: Vec2 = [origin[0] + dx * r, origin[1] + dy * r];
          for (let wi = 0; wi < riverWfs.length; wi += 1) {
            if (pointInPolygon(pt, openRing(riverWfs[wi].polygon))) return wi;
          }
        }
        return -1;
      };

      const islandBlocks =
        riverWfs.length >= 2
          ? islandLayout.blocks.filter((blk) => {
              if (blk.kind === 'farm' || blk.polygon.length < 3) return false;
              const c = polygonCentroid(openRing(blk.polygon));
              if (inAnyRiver(c)) return false;
              // Genuine river-island block sits strictly between TWO distinct split river channel polygons
              for (const deg of [0, 45, 90, 135]) {
                const rad = (deg * Math.PI) / 180;
                const dx = Math.cos(rad);
                const dy = Math.sin(rad);
                const hitPos = rayHitRiverIndex(c, dx, dy, 140);
                const hitNeg = rayHitRiverIndex(c, -dx, -dy, 140);
                if (hitPos >= 0 && hitNeg >= 0 && hitPos !== hitNeg) {
                  return true;
                }
              }
              return false;
            })
          : [];
      const totalBridges = riverWfs.reduce((sum, wf) => sum + (wf.bridges?.length ?? 0), 0);

      if (riverWfs.length < 2 || islandBlocks.length < 1) {
        failures.push(
          `river_island: expected split river channels (>= 2, got ${riverWfs.length}) enclosing >= 1 real urban island block (got ${islandBlocks.length})`,
        );
      }
      if (totalBridges < 2) {
        failures.push(
          `river_island: expected >= 2 cross-channel bridges connecting the island, got ${totalBridges}`,
        );
      }

      expect(failures, failures.join('\n')).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    '[CITY-P1-1] connects BOTH bank approach ends of every cross-river bridge flush (<= 1.5u) to real L1/L2 arterial/street network',
    () => {
      const triple = buildPresetCity('triple-ring-imperial-metropolis');
      const procRiverBp: CityBlueprintSpec = {
        title: '双桥河都',
        settlementKind: 'capital',
        stackMode: 'single',
        wallRings: 2,
        waterFeatureMode: 'through_river',
        cityScale: 'grand_city',
        tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F', shortCode: '1F', radiusRatio: 1.0 }],
        landmarks: [],
        namedStreets: [],
      };
      const procDoc = generateSettlementStreetMap({
        seed: 'w2-through-river-bridges-01',
        title: '双桥河都',
        settlementKind: 'capital',
        scaleKind: 'settlement',
        cityBlueprint: procRiverBp,
      });

      const failures: string[] = [];
      for (const [label, layout] of [
        ['triple-ring-imperial-metropolis', triple.layout],
        ['procedural-through-river-capital', getStreetLayout(procDoc)],
      ] as const) {
        const riverBridges = layout.waterFeatures
          .filter((wf) => wf.kind === 'river' || wf.kind === 'canal')
          .flatMap((wf) => (wf.bridges ?? []).map((br, idx) => ({ wfId: wf.id, idx, br })));

        expect(riverBridges.length, `${label} must have cross-river bridges`).toBeGreaterThanOrEqual(2);

        // Real connecting road network (L1/L2, excluding the bridge deck segment itself!)
        const roadNetwork = layout.streets.filter(
          (st) =>
            !st.elevated &&
            !st.id.startsWith('st-bridge-') &&
            (st.kind === 'arterial' || st.kind === 'street') &&
            st.points.length >= 2,
        );
        // Non-quay inland arterials/streets so bridges connect to the city grid, not isolated quays alone
        const inlandArterialOrStreet = roadNetwork.filter(
          (st) => !st.id.startsWith('st-quay-bank-') && !st.id.startsWith('st-canal-quay-'),
        );

        for (const { wfId, idx, br } of riverBridges) {
          const halfL = (br.length ?? Math.max(18, br.width * 2.5)) * 0.5;
          const endA: Vec2 = [
            br.position[0] + Math.cos(br.angle) * halfL,
            br.position[1] + Math.sin(br.angle) * halfL,
          ];
          const endB: Vec2 = [
            br.position[0] - Math.cos(br.angle) * halfL,
            br.position[1] - Math.sin(br.angle) * halfL,
          ];

          for (const [endLabel, pt] of [
            ['bankA', endA],
            ['bankB', endB],
          ] as const) {
            let bestNetD = Infinity;
            for (const st of roadNetwork) {
              const d = distanceToPolyline(pt, st.points);
              if (d < bestNetD) bestNetD = d;
            }
            if (bestNetD > 1.5) {
              failures.push(
                `[${label}] ${wfId} bridge#${idx} ${endLabel} @(${pt[0].toFixed(1)},${pt[1].toFixed(1)}): nearest L1/L2 road is ${bestNetD.toFixed(2)}u > 1.5u`,
              );
            }
          }

          // Also ensure each bridgehead feeds into an inland L1/L2 street (not stranded in empty farmland)
          let minInlandA = Infinity;
          let minInlandB = Infinity;
          for (const st of inlandArterialOrStreet) {
            minInlandA = Math.min(minInlandA, distanceToPolyline(endA, st.points));
            minInlandB = Math.min(minInlandB, distanceToPolyline(endB, st.points));
          }
          if (Math.max(minInlandA, minInlandB) > 1.5) {
            failures.push(
              `[${label}] ${wfId} bridge#${idx}: bank approach not tied to inland L1/L2 street (bankA=${minInlandA.toFixed(2)}u, bankB=${minInlandB.toFixed(2)}u > 1.5u)`,
            );
          }
        }
      }

      expect(failures, failures.join('\n')).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    '[CITY-P1-2 & CITY-P1-3] breaks mechanical L4 passage dominance (passage/(alley+passage) < 0.80) and cuts acute < 35 deg junctions below 40 on imperial & triple-ring capitals',
    () => {
      const failures: string[] = [];

      for (const presetId of [
        'triple-ring-imperial-metropolis',
        'eastern-imperial-grid-capital',
      ] as const) {
        const { layout } = buildPresetCity(presetId);
        const alleyCount = layout.streets.filter((s) => s.kind === 'alley').length;
        const passageCount = layout.streets.filter((s) => s.kind === 'passage').length;
        const totalFine = alleyCount + passageCount;
        const passageShare = totalFine > 0 ? passageCount / totalFine : 1;
        const acuteCount = countAcuteStreetJunctions(layout.streets, 35);

        if (totalFine === 0 || passageShare >= 0.8) {
          failures.push(
            `[${presetId}] L4 passage share too high: ${passageCount}/${totalFine} = ${(passageShare * 100).toFixed(1)}% (must be < 80%)`,
          );
        }
        if (acuteCount >= 40) {
          failures.push(
            `[${presetId}] acute (<35°) street junction count = ${acuteCount} (must be < 40)`,
          );
        }
      }

      expect(failures, failures.join('\n')).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    '[CITY-P0-3] enforces 4-tier (1F/2F/3F/B1) fantasy citadel spatial integrity across vertical links, terrace radii, 1F cutout, upper anchor leak, and B1 underworld blocks',
    () => {
      const fourTierBp: CityBlueprintSpec = {
        title: '四层白石圣都',
        settlementKind: 'capital',
        stackMode: 'tiered_citadel',
        morphology: 'organic_medieval',
        wallRings: 2,
        waterFeatureMode: 'through_river',
        cityScale: 'grand_city',
        prosperity: 'bustling',
        tiers: [
          { id: 'floor-b1', zIndex: -1, label: 'B1 地下暗渠层', shortCode: 'B1', role: 'underworld', radiusRatio: 0.72 },
          { id: 'floor-1f', zIndex: 0, label: '1F 外城平民层', shortCode: '1F', role: 'outer', radiusRatio: 1.0 },
          { id: 'floor-2f', zIndex: 1, label: '2F 商业公会层', shortCode: '2F', role: 'commercial', radiusRatio: 0.72 },
          { id: 'floor-3f', zIndex: 2, label: '3F 圣都王宫层', shortCode: '3F', role: 'citadel', radiusRatio: 0.50 },
        ],
        landmarks: [
          { id: 'lm_4t_adv', name: '冒险者公会', category: 'adventurer_guild', tierId: 'floor-1f', size: 'large' },
          { id: 'lm_4t_mkt', name: '白银商会', category: 'market', tierId: 'floor-2f', size: 'large' },
          { id: 'lm_4t_pal', name: '白石王宫', category: 'palace', tierId: 'floor-3f', size: 'monumental' },
          { id: 'lm_4t_bm', name: '暗渠黑市', category: 'black_market', tierId: 'floor-b1', size: 'medium' },
        ],
        namedStreets: [],
      };

      const groundAnchors: BoundaryAnchor[] = [
        { id: 'ba_4t_n', edge: 'north', edgeOffset: 0.5, position: [W * 0.5, 0], angleRad: -Math.PI * 0.5, kind: 'road', label: '↑ 北门官道' },
        { id: 'ba_4t_s', edge: 'south', edgeOffset: 0.5, position: [W * 0.5, H], angleRad: Math.PI * 0.5, kind: 'road', label: '↓ 南门官道' },
        { id: 'ba_4t_w', edge: 'west', edgeOffset: 0.5, position: [0, H * 0.5], angleRad: Math.PI, kind: 'road', label: '← 西门官道' },
        { id: 'ba_4t_e', edge: 'east', edgeOffset: 0.5, position: [W, H * 0.5], angleRad: 0, kind: 'road', label: '→ 东门官道' },
      ];

      const ctx: MapGeneratorContextWithEra = {
        seed: 'w2-4tier-fantasy-citadel',
        title: '四层白石圣都',
        settlementKind: 'capital',
        scaleKind: 'settlement',
        eraPreset: 'fantasy',
        cityBlueprint: fourTierBp,
        boundaryAnchors: groundAnchors,
      };
      const doc = generateSettlementStreetMap(ctx);
      const layoutsByLayer = doc.extensions?.[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] as
        | Record<string, StreetLayoutScene>
        | undefined;
      expect(layoutsByLayer, 'multi-tier city must store wms.streetLayoutsByLayer').toBeDefined();

      const layout1F = layoutsByLayer!['floor-1f'];
      const layout2F = layoutsByLayer!['floor-2f'];
      const layout3F = layoutsByLayer!['floor-3f'];
      const layoutB1 = layoutsByLayer!['floor-b1'];
      expect(layout1F && layout2F && layout3F && layoutB1).toBeTruthy();

      const failures: string[] = [];

      // 1. 2F up vs down vertical link separation >= 24u
      const links2F = layout2F.verticalLinks ?? [];
      const up2F = links2F.filter((l) => l.direction === 'up');
      const down2F = links2F.filter((l) => l.direction === 'down');
      if (up2F.length === 0 || down2F.length === 0) {
        failures.push(`2F must have both up (${up2F.length}) and down (${down2F.length}) vertical links`);
      }
      for (const u of up2F) {
        for (const d of down2F) {
          const sep = dist(u.position, d.position);
          if (sep < 24) {
            failures.push(`2F vertical link overlap: ${u.id} vs ${d.id} dist=${sep.toFixed(1)}u < 24u`);
          }
        }
      }

      // 2. ZERO vertical links inside ordinary buildings across all tiers
      for (const [tierCode, tl] of [
        ['1F', layout1F],
        ['2F', layout2F],
        ['3F', layout3F],
        ['B1', layoutB1],
      ] as const) {
        const bldgs = synthesizeFineUrbanBuildings(tl).buildings;
        for (const vl of tl.verticalLinks ?? []) {
          const inside = bldgs.find((b) => pointInPolygon(vl.position, openRing(b.polygon)));
          if (inside) {
            failures.push(`${tierCode}: vertical link ${vl.id} sits inside ordinary building ${inside.id}`);
          }
        }
      }

      // 3. Fantasy surface tiers (1F/2F/3F) use stairway or ramp — ZERO modern elevators
      const surfaceIds = new Set(['floor-1f', 'floor-2f', 'floor-3f']);
      for (const tl of [layout1F, layout2F, layout3F]) {
        for (const vl of tl.verticalLinks ?? []) {
          if (surfaceIds.has(vl.fromLayerId) && surfaceIds.has(vl.toLayerId)) {
            if (vl.kind !== 'stairway' && vl.kind !== 'ramp') {
              failures.push(`fantasy surface vertical link ${vl.id} has forbidden kind="${vl.kind}" (expected stairway|ramp)`);
            }
          }
        }
      }

      // 4. 3F terrace radius ratio >= 0.45 of 1F outer radius (no multiplicative shrinkage)
      const ring1F = layout1F.tierMeta?.terraceOuterRing ?? layout1F.wall?.outerRing ?? [];
      const ring3F = layout3F.tierMeta?.terraceOuterRing ?? layout3F.wall?.outerRing ?? [];
      const actualRatio3F = meanRingRadius(ring3F) / Math.max(1e-3, meanRingRadius(ring1F));
      if ((layout3F.tierMeta?.radiusRatio ?? 0) < 0.45 || actualRatio3F < 0.45) {
        failures.push(
          `3F terrace shrank below 0.45 of 1F: metaRatio=${layout3F.tierMeta?.radiusRatio}, actualRadiusRatio=${actualRatio3F.toFixed(3)}`,
        );
      }

      // 5. On 1F, ZERO ordinary blocks & ZERO open river samples clip inside 2F solid terrace base
      const ring2F = layout2F.tierMeta?.terraceOuterRing ?? layout2F.wall?.outerRing ?? [];
      const inset2F = insetRingTowardCentroid(ring2F, 4.0);
      const clipped1FBlocks = layout1F.blocks.filter((blk) => {
        if (blk.kind === 'plaza' || blk.kind === 'park' || blk.polygon.length < 3) return false;
        return pointInPolygon(polygonCentroid(openRing(blk.polygon)), inset2F);
      });
      if (clipped1FBlocks.length > 0) {
        failures.push(`1F has ${clipped1FBlocks.length} ordinary block(s) clipping into 2F solid terrace footprint`);
      }
      const river1FClips = layout1F.waterFeatures
        .filter((wf) => wf.kind === 'river' && wf.centerline && wf.centerline.length >= 2)
        .flatMap((wf) => samplePolylineInteriorPoints(wf.centerline!, 10, 4))
        .filter((pt) => pointInPolygon(pt, inset2F));
      if (river1FClips.length > 0) {
        failures.push(`1F has ${river1FClips.length} open river centerline sample(s) clipping into 2F terrace base`);
      }

      // 6. On 2F & 3F, ZERO 1F ground-level outer-gate boundary anchors leak into upper terrace air
      const leaked2F = filterStreetLayoutBoundaryAnchors(groundAnchors, layout2F, W, H);
      const leaked3F = filterStreetLayoutBoundaryAnchors(groundAnchors, layout3F, W, H);
      if (leaked2F.length > 0 || leaked3F.length > 0) {
        failures.push(
          `upper tiers leaked 1F ground boundary anchors: 2F=${leaked2F.length}, 3F=${leaked3F.length}`,
        );
      }

      // 7. On B1 underworld, ZERO surface pitched-roof residential blocks
      const b1SurfaceResidential = layoutB1.blocks.filter((b) => b.kind === 'residential');
      if (b1SurfaceResidential.length > 0) {
        failures.push(
          `B1 underworld has ${b1SurfaceResidential.length} surface residential block(s) (expected 0)`,
        );
      }

      expect(failures, failures.join('\n')).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    '[ROUTE-P0-2 & ROUTE-P1-1] guarantees 0 post-smooth overland sea-bay cuts, 0 post-smooth X-crossings across templates, and custom-lake + planar-guard compliance in mutations.ts',
    () => {
      // Part A: Multi-seed procedural worlds across single-continent / archipelago / inland-sea
      const worldCases: Array<{
        seed: string;
        template: ContinentTemplate;
        cellCount: number;
        density: number;
        seaLevel?: number;
        roughness?: number;
      }> = [
        { seed: 'avalon-42', template: 'single-continent', cellCount: 600, density: 0.72 },
        { seed: 'w2-ow-sc-02', template: 'single-continent', cellCount: 380, density: 0.55 },
        { seed: 'w2-ow-arch-01', template: 'archipelago', cellCount: 550, density: 0.78, seaLevel: 0.5, roughness: 0.65 },
        { seed: 'w2-ow-inland-03', template: 'inland-sea', cellCount: 600, density: 0.85, seaLevel: 0.5, roughness: 0.72 },
      ];

      const failures: string[] = [];

      for (const wc of worldCases) {
        const doc = generateDocument(wc.seed, {
          template: wc.template,
          cellCount: wc.cellCount,
          realmCount: 4,
          settlementDensity: wc.density,
          ...(wc.seaLevel !== undefined ? { seaLevel: wc.seaLevel } : {}),
          ...(wc.roughness !== undefined ? { roughness: wc.roughness } : {}),
        });
        const scene = buildRenderScene(doc);
        const landPolys = scene.landmasses
          .filter((lm) => !lm.isLake && lm.points.length >= 3)
          .map((lm) => openRing(lm.points));

        const overlandSmoothed: Array<{
          id: string;
          fromId?: string | null;
          toId?: string | null;
          smoothed: Vec2[];
        }> = [];

        for (const route of scene.routes) {
          if (route.kind !== 'road' && route.kind !== 'railway') continue;
          if (route.waypoints.length < 2) continue;
          const smoothed = smoothRoutePolyline(route.waypoints, 4);
          overlandSmoothed.push({
            id: route.id,
            fromId: route.fromId,
            toId: route.toId,
            smoothed,
          });

          const samples = samplePolylineInteriorPoints(smoothed, 6, 8);
          let bayCuts = 0;
          for (const pt of samples) {
            const onLand = landPolys.some((poly) => pointInPolygon(pt, poly));
            if (!onLand) {
              const distToCoast =
                landPolys.length > 0
                  ? Math.min(...landPolys.map((poly) => polyBoundaryDistance(pt, poly)))
                  : Infinity;
              if (distToCoast > 1.0) bayCuts += 1;
            }
          }
          if (bayCuts > 0) {
            failures.push(
              `[${wc.seed}/${wc.template}] overland ${route.kind} ${route.id} has ${bayCuts} smoothed sample(s) cutting into open ocean/bay`,
            );
          }
        }

        const xCrossings = countPostSmoothOpenCrossings(overlandSmoothed);
        if (xCrossings.length > 0) {
          failures.push(
            `[${wc.seed}/${wc.template}] ${xCrossings.length} post-smooth overland X-crossing(s): ${xCrossings.slice(0, 3).join('; ')}`,
          );
        }
      }

      // Part B: Custom lake avoidance + LandRoutePlanarGuard in applyMutation('route:create', autoPath: true)
      let mutDoc = generateDocument('w2-custom-lake-mut-01', {
        template: 'single-continent',
        cellCount: 360,
        seaLevel: 0.12,
        roughness: 0.15,
        realmCount: 2,
        settlementDensity: 0,
      });
      // Place 4 settlements on guaranteed dry inland plateau around canvas center (800, 500)
      const cx = W * 0.5;
      const cy = H * 0.5;
      for (const [id, name, pos] of [
        ['st_west', '西原镇', [cx - 190, cy] as Vec2],
        ['st_east', '东原镇', [cx + 190, cy] as Vec2],
        ['st_north', '北原镇', [cx, cy - 170] as Vec2],
        ['st_south', '南原镇', [cx, cy + 170] as Vec2],
      ] as const) {
        mutDoc = applyMutation(mutDoc, {
          type: 'settlement:create',
          settlement: {
            id,
            name,
            kind: 'town',
            position: pos,
            realmId: null,
            importance: 3,
          },
        }).document;
      }

      // Add a large custom lake squarely between st_west and st_east
      const lakeR = 52;
      const lakePoly: Vec2[] = [];
      for (let i = 0; i < 12; i += 1) {
        const a = (i / 12) * Math.PI * 2;
        lakePoly.push([cx + Math.cos(a) * lakeR, cy + Math.sin(a) * lakeR]);
      }
      mutDoc = applyMutation(mutDoc, {
        type: 'geography:add_lake',
        lake: { id: 'lake_center_barrier', name: '镜心大湖', polygon: lakePoly },
      }).document;

      const lakeRoadRes = applyMutation(mutDoc, {
        type: 'route:create',
        route: {
          id: 'route_ew_lake_avoid',
          name: '环湖东西商道',
          kind: 'road',
          fromId: 'st_west',
          toId: 'st_east',
          autoPath: true,
        },
      });
      mutDoc = lakeRoadRes.document;
      const ewRoute = mutDoc.layers.routes.find((r) => r.id === 'route_ew_lake_avoid');
      expect(ewRoute, 'route:create autoPath must emit ewRoute').toBeDefined();
      const ewSmoothed = smoothRoutePolyline(ewRoute!.waypoints, 4);
      const ewLakeHits = samplePolylineInteriorPoints(ewSmoothed, 6, 8).filter((pt) =>
        pointInPolygon(pt, lakePoly),
      );
      if (ewLakeHits.length > 0) {
        failures.push(
          `mutations.ts autoPath road crossed custom lake interior (${ewLakeHits.length} smoothed sample(s) inside lake)`,
        );
      }

      // Now remove the lake and create a clean E-W trunk + crossing N-S autoPath road to test LandRoutePlanarGuard
      let planarDoc = generateDocument('w2-mut-planar-01', {
        template: 'single-continent',
        cellCount: 360,
        seaLevel: 0.12,
        roughness: 0.15,
        realmCount: 2,
        settlementDensity: 0,
      });
      for (const [id, name, pos] of [
        ['pl_w', '西哨', [cx - 120, cy] as Vec2],
        ['pl_e', '东哨', [cx + 120, cy] as Vec2],
        ['pl_n', '北哨', [cx, cy - 130] as Vec2],
        ['pl_s', '南哨', [cx, cy + 130] as Vec2],
      ] as const) {
        planarDoc = applyMutation(planarDoc, {
          type: 'settlement:create',
          settlement: {
            id,
            name,
            kind: 'town',
            position: pos,
            realmId: null,
            importance: 3,
          },
        }).document;
      }
      planarDoc = applyMutation(planarDoc, {
        type: 'route:create',
        route: {
          id: 'pl_route_ew',
          name: '东西干道',
          kind: 'road',
          fromId: 'pl_w',
          toId: 'pl_e',
          autoPath: true,
        },
      }).document;
      planarDoc = applyMutation(planarDoc, {
        type: 'route:create',
        route: {
          id: 'pl_route_ns',
          name: '南北干道',
          kind: 'road',
          fromId: 'pl_n',
          toId: 'pl_s',
          autoPath: true,
        },
      }).document;
      const rEW = planarDoc.layers.routes.find((r) => r.id === 'pl_route_ew')!;
      const rNS = planarDoc.layers.routes.find((r) => r.id === 'pl_route_ns')!;
      const mutCrossings = countPostSmoothOpenCrossings([
        { id: rEW.id, fromId: rEW.fromId, toId: rEW.toId, smoothed: smoothRoutePolyline(rEW.waypoints, 4) },
        { id: rNS.id, fromId: rNS.fromId, toId: rNS.toId, smoothed: smoothRoutePolyline(rNS.waypoints, 4) },
      ]);
      if (mutCrossings.length > 0) {
        failures.push(
          `mutations.ts route:create autoPath violated LandRoutePlanarGuard: ${mutCrossings.join('; ')}`,
        );
      }

      expect(failures, failures.join('\n')).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    '[ROUTE-P0-3 & CITY-P2-1] forwards blueprint cityScale into materializeChildNode metersPerUnit (5.0 m/u for megacity) and refreshes child boundaryAnchors dynamically via refreshChildNodeBoundaryAnchors',
    () => {
      let parentDoc = generateDocument('w2-atlas-sync-01', {
        template: 'single-continent',
        cellCount: 300,
        realmCount: 3,
        settlementDensity: 0.45,
      });
      // Ensure a deterministic 'city' (NOT 'capital') settlement so 3.0 vs 5.0 m/u is unambiguously tested
      parentDoc = applyMutation(parentDoc, {
        type: 'settlement:create',
        settlement: {
          id: 'settle_mega_target',
          name: '星辰巨市',
          kind: 'city',
          position: [W * 0.45, H * 0.5],
          realmId: null,
          importance: 4,
        },
      }).document;
      parentDoc = applyMutation(parentDoc, {
        type: 'settlement:create',
        settlement: {
          id: 'settle_east_neighbor',
          name: '东岭港',
          kind: 'town',
          position: [W * 0.72, H * 0.5],
          realmId: null,
          importance: 3,
        },
      }).document;

      const parentScene = buildRenderScene(parentDoc);
      const manifest = createAtlasManifest(parentDoc);

      const megaBlueprint: CityBlueprintSpec = {
        title: '星辰巨市',
        settlementKind: 'city',
        stackMode: 'single',
        wallRings: 3,
        waterFeatureMode: 'through_river',
        cityScale: 'megacity',
        prosperity: 'metropolis',
        tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F', shortCode: '1F', radiusRatio: 1.0 }],
        landmarks: [],
        namedStreets: [],
      };

      const materialized = materializeChildNode(
        manifest,
        parentDoc,
        parentScene,
        {
          parentNodeId: manifest.rootNodeId,
          anchorRef: {
            entityId: 'settle_mega_target',
            layer: 'settlements',
            position: [W * 0.45, H * 0.5],
          },
          settlementKind: 'city',
          cityBlueprint: megaBlueprint,
        },
      );

      const failures: string[] = [];

      // 1. Megacity cityScale must produce 5.0 m/u (not short-circuited to 3.0 m/u)
      if (materialized.node.metersPerUnit !== 5.0) {
        failures.push(
          `materializeChildNode megacity node.metersPerUnit expected 5.0, got ${materialized.node.metersPerUnit}`,
        );
      }
      if (materialized.document.coordinateSystem.scale.unitsPerLogicalUnit !== 5.0) {
        failures.push(
          `child document physical scale expected 5.0 m/u, got ${materialized.document.coordinateSystem.scale.unitsPerLogicalUnit}`,
        );
      }

      // 2. Dynamically mutate parent routes & refresh child boundaryAnchors via frozen helper contract
      const nextParentDoc = applyMutation(parentDoc, {
        type: 'route:create',
        route: {
          id: 'route_new_east_rail',
          name: '东岭新干线',
          kind: 'railway',
          fromId: 'settle_mega_target',
          toId: 'settle_east_neighbor',
          waypoints: [
            [W * 0.45, H * 0.5],
            [W * 0.58, H * 0.5],
            [W * 0.72, H * 0.5],
          ],
        },
      }).document;
      const nextParentScene = buildRenderScene(nextParentDoc);

      const refreshFn = (atlasTreeModule as Record<string, unknown>)[
        'refreshChildNodeBoundaryAnchors'
      ] as RefreshChildNodeBoundaryAnchorsFn | undefined;
      if (typeof refreshFn !== 'function') {
        failures.push(
          'src/engine/atlasTree.ts must export refreshChildNodeBoundaryAnchors(manifest, parentDoc, parentScene, childNodeId, childDoc)',
        );
      } else {
        const refreshed = refreshFn(
          materialized.manifest,
          nextParentDoc,
          nextParentScene,
          materialized.node.nodeId,
          materialized.document,
        );

        const hasNewRailAnchor = refreshed.boundaryAnchors.some(
          (a) => a.kind === 'railway' && a.edge === 'east' && a.parentRouteId === 'route_new_east_rail',
        );
        if (!hasNewRailAnchor) {
          failures.push('refreshChildNodeBoundaryAnchors must inject newly added parent east railway anchor');
        }
        if (
          !refreshed.manifest.nodes[materialized.node.nodeId].boundaryAnchors?.some(
            (a) => a.parentRouteId === 'route_new_east_rail',
          )
        ) {
          failures.push('manifest stub boundaryAnchors must be updated after refresh');
        }
        const docAtlasExt = refreshed.document.extensions['wms.atlas'] as
          | { boundaryAnchors?: BoundaryAnchor[] }
          | undefined;
        if (!docAtlasExt?.boundaryAnchors?.some((a) => a.parentRouteId === 'route_new_east_rail')) {
          failures.push('childDoc wms.atlas.boundaryAnchors must be updated after refresh');
        }
      }

      expect(failures, failures.join('\n')).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    '[ROUTE-P1-2/3/4] connects newly added era villages to roads (0% isolated), eliminates archipelago land-sailing sea lanes, and hits 2-point air_lane parabolic arc apex in hitTest & overlayModel',
    () => {
      const failures: string[] = [];

      // Part A: Era rural supplement connects newly added villages to the road network
      const baseDoc = generateDocument('w2-era-villages-01', {
        template: 'single-continent',
        cellCount: 360,
        realmCount: 3,
        settlementDensity: 0.45,
      });
      const baseScene = buildRenderScene(baseDoc);

      for (const eraPreset of ['fantasy', 'steam', 'mixed'] as const) {
        const plan = populateEraRuralSettlements(baseDoc, baseScene, {
          eraPreset,
          maxNewSettlements: 8,
        });
        const newVillages = plan.settlementsToCreate.filter((s) => s.kind === 'village');
        if (newVillages.length === 0) {
          failures.push(`era=${eraPreset}: expected >= 1 newly created village`);
          continue;
        }
        const connectedIds = new Set<string>();
        for (const r of plan.routesToCreate) {
          if (r.fromId) connectedIds.add(r.fromId);
          if (r.toId) connectedIds.add(r.toId);
        }
        const isolated = newVillages.filter((v) => !v.id || !connectedIds.has(v.id));
        if (isolated.length > 0) {
          failures.push(
            `era=${eraPreset}: ${isolated.length}/${newVillages.length} newly added villages are completely isolated (0 roads connecting them)`,
          );
        }
      }

      // Part B: Archipelago sea lanes must have ZERO interior samples crossing dry inland mountain/forest terrain
      for (const seed of ['w2-arch-sea-01', 'w2-arch-sea-02', 'w2-arch-sea-03']) {
        const archDoc = generateDocument(seed, {
          template: 'archipelago',
          cellCount: 380,
          realmCount: 4,
          settlementDensity: 0.65,
        });
        const archScene = buildRenderScene(archDoc);
        const landPolys = archScene.landmasses
          .filter((lm) => !lm.isLake && lm.points.length >= 3)
          .map((lm) => openRing(lm.points));

        for (const route of archScene.routes) {
          if (route.kind !== 'sea_lane' || route.waypoints.length < 2) continue;
          const smoothed = smoothRoutePolyline(route.waypoints, 4);
          const samples = samplePolylineInteriorPoints(smoothed, 10, 22);
          let landSailHits = 0;
          for (const pt of samples) {
            const cid = archScene.mesh.findCell(pt[0], pt[1]);
            const cell = cid >= 0 ? archScene.cells[cid] : undefined;
            if (!cell || !cell.isLand) continue;
            const deepInLand = landPolys.some(
              (poly) => pointInPolygon(pt, poly) && polyBoundaryDistance(pt, poly) > 6,
            );
            if (deepInLand) landSailHits += 1;
          }
          if (landSailHits > 0) {
            failures.push(
              `[${seed}] sea_lane ${route.id} sails over inland dry terrain (${landSailHits} interior sample(s) > 6u inland)`,
            );
          }
        }
      }

      // Part C: 2-point air_lane parabolic arc apex hitTest + overlayModel midpoint '+' handle
      let airDoc = generateDocument('w2-air-arc-hit-01', {
        template: 'single-continent',
        cellCount: 160,
        realmCount: 1,
        settlementDensity: 0,
      });
      airDoc = applyMutation(airDoc, {
        type: 'route:create',
        route: {
          id: 'route_air_2pt',
          name: '云霄直飞航线',
          kind: 'air_lane',
          waypoints: [
            [260, 480],
            [940, 480],
          ],
        },
      }).document;
      const airScene = buildRenderScene(airDoc);
      const airRoute = airScene.routes.find((r) => r.id === 'route_air_2pt')!;
      const airGeom = buildAirLaneGeometry(airRoute.waypoints);
      const apex = airGeom.midpoint!.point;

      const apexHit = hitTest(airScene, apex, 12);
      if (apexHit.kind !== 'route' || apexHit.entityId !== 'route_air_2pt') {
        failures.push(
          `hitTest at 2-point air_lane parabolic apex (${apex[0].toFixed(1)}, ${apex[1].toFixed(1)}) missed: got kind=${apexHit.kind}, entityId=${apexHit.entityId ?? 'none'}`,
        );
      }

      const overlay = buildInteractiveOverlayModel(
        airScene,
        getThemeTokens('modern-atlas'),
        undefined,
        { tx: 0, ty: 0, scale: 1, viewportWidth: W, viewportHeight: H },
        { selectedEntityId: 'route_air_2pt' },
      );
      const midHandle = overlay.selectedRouteHandles?.find((h) => h.kind === 'midpoint');
      if (!midHandle) {
        failures.push('overlayModel missing midpoint "+" handle for selected 2-point air_lane');
      } else {
        const handleErr = dist(midHandle.worldPosition, apex);
        if (handleErr > 3.0) {
          failures.push(
            `overlayModel air_lane midpoint handle at (${midHandle.worldPosition[0].toFixed(1)}, ${midHandle.worldPosition[1].toFixed(1)}) is ${handleErr.toFixed(1)}u away from parabolic apex (${apex[0].toFixed(1)}, ${apex[1].toFixed(1)})`,
          );
        }
      }

      expect(failures, failures.join('\n')).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    '[CITY-P1-5] enforces all 5 Worldbook & Prompt NLP semantic contracts: compassHint placement, negation filtering, town scale accuracy, smart long-name truncation, and compound Chinese numerals',
    () => {
      const failures: string[] = [];

      // 1. Direction preservation (compassHint + actual rendered placement north of center)
      const dirBp = parseCityBlueprintPrompt('城北高台的星耀皇宫，东门外的百炼铁匠街');
      const palaceSpec = dirBp.landmarks.find(
        (l) => l.name.includes('星耀皇宫') || l.category === 'palace',
      ) as LandmarkSpecWithCompass | undefined;
      if (!palaceSpec || palaceSpec.compassHint !== 'north') {
        failures.push(
          `direction: palace compassHint expected "north", got "${palaceSpec?.compassHint ?? 'undefined'}"`,
        );
      }
      const eastStreetOrLm =
        dirBp.landmarks.find((l) => l.category === 'smith' || l.name.includes('铁匠')) ??
        dirBp.namedStreets.find((s) => s.name.includes('铁匠'));
      const eastCompassPreserved =
        eastStreetOrLm !== undefined &&
        ((eastStreetOrLm as { compassHint?: string }).compassHint === 'east' ||
          /东/.test(eastStreetOrLm.name) ||
          /东/.test(eastStreetOrLm.summary ?? ''));
      if (!eastCompassPreserved) {
        failures.push(
          'direction: "东门外的百炼铁匠街" lost its east compass hint on parsed smith landmark/street',
        );
      }

      // Also verify all 4 cardinal compass hints (N/S/E/W) actually drive rendered landmark placement
      // using neutral landmark names that contain ZERO cardinal/mythic-direction characters!
      const dirBp4 = parseCityBlueprintPrompt(
        '城北高台的星耀圣殿，城南低谷的赤铜铁匠铺，城东高岗的金麦冒险者公会，城西丘陵的秘银大图书馆',
      );
      const compassChecks: Array<{
        keyword: string;
        cat: CityLandmarkSpec['category'];
        want: CompassHint;
      }> = [
        { keyword: '星耀', cat: 'cathedral', want: 'north' },
        { keyword: '赤铜', cat: 'smith', want: 'south' },
        { keyword: '金麦', cat: 'adventurer_guild', want: 'east' },
        { keyword: '秘银', cat: 'library', want: 'west' },
      ];
      for (const cc of compassChecks) {
        const spec = dirBp4.landmarks.find(
          (l) => l.name.includes(cc.keyword) || l.category === cc.cat,
        ) as LandmarkSpecWithCompass | undefined;
        if (!spec || spec.compassHint !== cc.want) {
          failures.push(
            `direction: "${cc.keyword}" compassHint expected "${cc.want}", got "${spec?.compassHint ?? 'undefined'}"`,
          );
        }
      }
      const dirDoc4 = generateSettlementStreetMap({
        seed: 'w2-nlp-compass-place-4dir',
        title: '四象王都',
        settlementKind: 'capital',
        scaleKind: 'settlement',
        cityBlueprint: dirBp4,
      });
      const dirLayout4 = getStreetLayout(dirDoc4);
      const dirCore4 = dirLayout4.coreCenter ?? CENTER;
      for (const cc of compassChecks) {
        const rendered = (dirLayout4.landmarks ?? []).find(
          (l) => l.name.includes(cc.keyword) || l.category === cc.cat,
        );
        if (!rendered) {
          failures.push(`direction placement: missing rendered landmark for "${cc.keyword}"`);
          continue;
        }
        const ok =
          cc.want === 'north'
            ? rendered.position[1] < dirCore4[1]
            : cc.want === 'south'
              ? rendered.position[1] > dirCore4[1]
              : cc.want === 'east'
                ? rendered.position[0] > dirCore4[0]
                : rendered.position[0] < dirCore4[0];
        if (!ok) {
          failures.push(
            `direction placement (${cc.want}): "${rendered.name}" at (${rendered.position[0].toFixed(1)}, ${rendered.position[1].toFixed(1)}) did not honor compassHint vs coreCenter (${dirCore4[0].toFixed(1)}, ${dirCore4[1].toFixed(1)})`,
          );
        }
      }

      // 2. Negation scope filter
      const negBp = parseCityBlueprintPrompt(
        '这是一座没有运河、也没有皇宫、不设黑市的边陲贸易镇',
      );
      if (negBp.waterFeatureMode === 'canal_network' || negBp.waterFeatureMode === 'through_river') {
        failures.push(
          `negation: "没有运河" erroneously triggered waterFeatureMode="${negBp.waterFeatureMode}"`,
        );
      }
      const badNegLandmarks = negBp.landmarks.filter(
        (l) =>
          /皇宫|黑市|没有|不设/.test(l.name) ||
          l.category === 'palace' ||
          l.category === 'black_market',
      );
      if (badNegLandmarks.length > 0) {
        failures.push(
          `negation: emitted negated landmark(s): [${badNegLandmarks.map((l) => `${l.name}(${l.category})`).join(', ')}]`,
        );
      }
      const badNegStreets = negBp.namedStreets.filter((s) => /运河|没有/.test(s.name));
      if (badNegStreets.length > 0) {
        failures.push(
          `negation: emitted negated street(s): [${badNegStreets.map((s) => s.name).join(', ')}]`,
        );
      }

      // 3. Worldbook population / settlement-kind scale accuracy (3,000-pop frontier town != megacity)
      const syntheticTownWb = {
        entries: {
          '0': {
            uid: 0,
            comment: '[城市] 松溪镇总览',
            key: ['松溪镇'],
            content: '松溪镇是一座常住人口三千人的边陲小镇，以伐木、毛皮交易与商队补给为生。',
          },
          '1': {
            uid: 1,
            comment: '[地标] 松溪镇-老松酒馆',
            key: ['老松酒馆', '松溪镇'],
            content: '位于松溪镇主街拐角的木结构小酒馆，猎人与商旅常在此歇脚。',
          },
          '2': {
            uid: 2,
            comment: '[地标] 松溪镇-北溪旅店',
            key: ['北溪旅店', '松溪镇'],
            content: '店主年轻时曾游历王都，如今归隐松溪镇经营这座温馨的小客栈。',
          },
          '3': {
            uid: 3,
            comment: '[地标] 松溪镇-青铁锻造坊',
            key: ['青铁锻造坊', '松溪镇'],
            content: '松溪镇唯一的老铁匠铺，负责修补农具、马蹄铁与猎刀。',
          },
          '4': {
            uid: 4,
            comment: '[地标] 松溪镇-山货集市',
            key: ['山货集市', '松溪镇'],
            content: '松溪镇每月逢五开市的露天小集市，交易山货药材。',
          },
          '5': {
            uid: 5,
            comment: '[地标] 松溪镇-木栅瞭望哨',
            key: ['木栅瞭望哨', '松溪镇'],
            content: '松溪镇北口简易木栅与民兵值守哨塔。',
          },
        },
      };
      const wbIndex = indexWorldbookText(JSON.stringify(syntheticTownWb), 'synthetic-town.json');
      const townQuery = queryWorldbookForCity(wbIndex, '松溪镇');
      if (townQuery.suggestedCityScale !== 'town') {
        failures.push(
          `worldbook scale: 3,000-pop frontier town "松溪镇" misclassified as "${townQuery.suggestedCityScale}" (expected "town")`,
        );
      }

      // 4. Smart long-name truncation (preserves recognizable leading proper name without crude left-chopping)
      const longBp = parseCityBlueprintPrompt(
        '城中建有帝国皇家奥术炼金术师协会中央秘银大图书馆',
      );
      const longLm = longBp.landmarks.find((l) => l.category === 'library' || l.name.includes('图书'));
      if (!longLm) {
        failures.push('truncation: failed to extract long library landmark');
      } else if (!longLm.name.startsWith('帝国') || !longLm.name.endsWith('图书馆') || longLm.name.length > 16) {
        failures.push(
          `truncation: long landmark name "${longLm.name}" lost leading proper name ("帝国...") or suffix ("...图书馆") or exceeded 16 chars`,
        );
      }

      // 5. Compound Chinese numerals via exported parseChineseNumeral + prompt parsing
      const parseNumFn = (cityBlueprintParserModule as Record<string, unknown>)[
        'parseChineseNumeral'
      ] as ParseChineseNumeralFn | undefined;
      if (typeof parseNumFn !== 'function') {
        failures.push('numerals: src/generators/cityBlueprintParser.ts must export parseChineseNumeral(text)');
      } else {
        const expectedPairs: Array<[string, number]> = [
          ['三', 3],
          ['两', 2],
          ['十', 10],
          ['十二', 12],
          ['十五', 15],
          ['二十三', 23],
        ];
        for (const [raw, want] of expectedPairs) {
          const got = parseNumFn(raw);
          if (got !== want) {
            failures.push(`numerals: parseChineseNumeral("${raw}") expected ${want}, got ${String(got)}`);
          }
        }
      }
      const compoundInnBp = parseCityBlueprintPrompt('建有十二家旅店、三座酒馆');
      const innCount = compoundInnBp.landmarks.filter((l) => l.category === 'inn').length;
      if (innCount < 6) {
        failures.push(
          `numerals: "建有十二家旅店" expanded only ${innCount} inn(s) (expected >= 6, proving compound "十二" was parsed instead of defaulting to 1)`,
        );
      }

      expect(failures, failures.join('\n')).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );
});
