/**
 * World Map Studio — Phase 4 Polygon Boolean Fusion, Cross-Realm De-Overlap & Nonzero Winding Tests
 *
 * Covers Shared Contract #88 ① end-to-end:
 *  1. Pure-memory winding normalization (`signedRingArea`, `normalizePolygonWinding`,
 *     `normalizeMultiPolygonWinding`) in screen space (+X right, +Y down: outer CW > 0, hole CCW < 0).
 *  2. Same-realm repeated overlapping `realm:addPolygon` calls (simulating magic-wand & polygon lasso
 *     multi-overlap claiming) fuse via `mergeRealmPolygons` into a single clean CW outer ring
 *     with zero self-intersections and zero accidental interior holes.
 *  3. Disjoint exclaves preserve exact lossless vertex coordinates; multi-island bridging fuses into
 *     one clean outer ring; donut rings automatically extract a canonical CCW inner hole (`< 0`).
 *  4. Cross-realm overlapping claims (`subtractOthers: true` default) carve unlocked neighbors so
 *     overlap area drops to ~0, populate `affectedEntityIds`, update neighbor `labelAnchor`, clear
 *     `geometry` without deleting realm metadata on full engulfment, protect `locked: true` neighbors,
 *     and preserve overlaps when `subtractOthers: false`.
 *  5. `exportToSvg` emits `fill-rule="nonzero"` (and zero `fill-rule="evenodd"`) for realm `<path>`s.
 *  6. `createUndoManager` restores both the active realm and all subtracted/engulfed neighbors in 1 `undo()`.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  applyMutation,
  buildRenderScene,
  createUndoManager,
  generateDocument,
  mergeRealmPolygons,
  normalizeMultiPolygonWinding,
  normalizePolygonWinding,
  signedRingArea,
  subtractRealmOverlap,
} from '../../src/engine';
import { pointInPolygonWithHoles } from '../../src/engine/geometry';
import { exportToSvg, renderSceneToContext } from '../../src/renderer';
import {
  createDefaultLayerVisibility,
  validateDocument,
  type MapDocumentV1,
  type Vec2,
  type ViewportTransform,
} from '../../src/schema';
import { getThemeTokens } from '../../src/themes';

/* -------------------------------------------------------------------------- */
/* Geometry Helpers for Strict Topological & Overlap Assertions               */
/* -------------------------------------------------------------------------- */

function makeRectCW(x0: number, y0: number, x1: number, y1: number): Vec2[] {
  return [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
    [x0, y0],
  ];
}

function makeRectCCW(x0: number, y0: number, x1: number, y1: number): Vec2[] {
  return [
    [x0, y0],
    [x0, y1],
    [x1, y1],
    [x1, y0],
    [x0, y0],
  ];
}

function makeCircleRing(
  cx: number,
  cy: number,
  radius: number,
  segments = 32,
  clockwise = true,
): Vec2[] {
  const ring: Vec2[] = [];
  for (let i = 0; i < segments; i += 1) {
    const angle = ((clockwise ? 1 : -1) * i * Math.PI * 2) / segments;
    ring.push([cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius]);
  }
  ring.push([ring[0][0], ring[0][1]]);
  return ring;
}

function isClosedRing(ring: readonly Vec2[]): boolean {
  if (ring.length < 4) return false;
  const first = ring[0];
  const last = ring[ring.length - 1];
  return Math.abs(first[0] - last[0]) <= 1e-6 && Math.abs(first[1] - last[1]) <= 1e-6;
}

function cross2(a: Vec2, b: Vec2, c: Vec2): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function segmentsProperlyIntersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const eps = 1e-6;
  const d1 = cross2(a, b, c);
  const d2 = cross2(a, b, d);
  const d3 = cross2(c, d, a);
  const d4 = cross2(c, d, b);
  return (
    ((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) &&
    ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))
  );
}

/**
 * Verifies a closed ring has zero proper edge-to-edge self-intersections.
 */
function hasRingSelfIntersection(ring: readonly Vec2[]): boolean {
  const openLen = isClosedRing(ring) ? ring.length - 1 : ring.length;
  if (openLen < 4) return false;
  for (let i = 0; i < openLen; i += 1) {
    const a1 = ring[i];
    const a2 = ring[(i + 1) % openLen];
    for (let j = i + 2; j < openLen; j += 1) {
      if (i === 0 && j === openLen - 1) continue; // Adjacent closing edge
      const b1 = ring[j];
      const b2 = ring[(j + 1) % openLen];
      if (segmentsProperlyIntersect(a1, a2, b1, b2)) {
        return true;
      }
    }
  }
  return false;
}

function netMultiPolygonArea(polygons: readonly (readonly (readonly Vec2[])[])[]): number {
  let total = 0;
  for (const poly of polygons) {
    if (poly.length === 0) continue;
    total += Math.abs(signedRingArea(poly[0]));
    for (let h = 1; h < poly.length; h += 1) {
      total -= Math.abs(signedRingArea(poly[h]));
    }
  }
  return total;
}

function pointInMultiPolygon(
  pt: Vec2,
  polygons: readonly (readonly (readonly Vec2[])[])[],
): boolean {
  for (const poly of polygons) {
    if (pointInPolygonWithHoles(pt, poly as Vec2[][])) {
      return true;
    }
  }
  return false;
}

/**
 * Estimates overlapping area between two multi-polygons inside a given sampling box
 * via uniform deterministic grid quadrature.
 */
function estimateOverlapArea(
  polysA: readonly (readonly (readonly Vec2[])[])[],
  polysB: readonly (readonly (readonly Vec2[])[])[],
  bounds: [number, number, number, number],
  samplesPerAxis = 50,
): number {
  const [minX, minY, maxX, maxY] = bounds;
  const dx = (maxX - minX) / samplesPerAxis;
  const dy = (maxY - minY) / samplesPerAxis;
  let hits = 0;
  for (let iy = 0; iy < samplesPerAxis; iy += 1) {
    const py = minY + (iy + 0.5) * dy;
    for (let ix = 0; ix < samplesPerAxis; ix += 1) {
      const px = minX + (ix + 0.5) * dx;
      const pt: Vec2 = [px, py];
      if (pointInMultiPolygon(pt, polysA) && pointInMultiPolygon(pt, polysB)) {
        hits += 1;
      }
    }
  }
  return hits * dx * dy;
}

function createCleanBackdropDoc(seed = 'phase4-poly-bool'): MapDocumentV1 {
  const doc = generateDocument(seed, {
    template: 'blank-ocean',
    cellCount: 400,
    realmCount: 0,
    settlementDensity: 0,
  });
  doc.view.themeId = 'tracing-overlay';
  doc.view.backdrop = {
    assetId: 'bd_phase4_test',
    hash: 'a'.repeat(64),
    mimeType: 'image/png',
    width: 3200,
    height: 2000,
    byteSize: 2_000_000,
    opacity: 1,
    brightness: 1,
    bounds: [0, 0, 1600, 1000],
  };
  return doc;
}

function createRealm(
  doc: MapDocumentV1,
  realm: {
    id: string;
    name: string;
    color: string;
    labelAnchor: Vec2;
    locked?: boolean;
    summary?: string;
  },
): MapDocumentV1 {
  return applyMutation(doc, {
    type: 'realm:create',
    realm: {
      id: realm.id,
      name: realm.name,
      type: 'kingdom',
      color: realm.color,
      labelAnchor: realm.labelAnchor,
      locked: realm.locked,
      summary: realm.summary,
      source: 'manual',
    },
  }).document;
}

/* -------------------------------------------------------------------------- */
/* Test Suite                                                                 */
/* -------------------------------------------------------------------------- */

describe('Phase 4 Task 1: Pure-Memory Polygon Boolean Fusion, Cross-Realm De-Overlap & Nonzero Rendering', () => {
  it('enforces CW outer (> 0) and CCW hole (< 0) winding in normalizePolygonWinding / normalizeMultiPolygonWinding', () => {
    const ccwOuter = makeRectCCW(100, 100, 300, 300);
    const cwHole = makeRectCW(150, 150, 250, 250);
    expect(signedRingArea(ccwOuter)).toBeLessThan(0);
    expect(signedRingArea(cwHole)).toBeGreaterThan(0);

    const normalized = normalizePolygonWinding([ccwOuter, cwHole]);
    expect(normalized).toHaveLength(2);
    expect(isClosedRing(normalized[0])).toBe(true);
    expect(isClosedRing(normalized[1])).toBe(true);
    expect(signedRingArea(normalized[0])).toBeGreaterThan(0);
    expect(signedRingArea(normalized[1])).toBeLessThan(0);
    expect(Math.abs(signedRingArea(normalized[0]) - 40_000)).toBeLessThan(1e-3);
    expect(Math.abs(signedRingArea(normalized[1]) + 10_000)).toBeLessThan(1e-3);

    // Multi-polygon normalizer strips degenerate rings while normalizing valid entries
    const multi = normalizeMultiPolygonWinding([
      [
        [
          [0, 0],
          [10, 0],
        ],
      ],
      [ccwOuter, cwHole],
    ]);
    expect(multi).toHaveLength(1);
    expect(signedRingArea(multi[0][0])).toBeGreaterThan(0);
    expect(signedRingArea(multi[0][1])).toBeLessThan(0);
  });

  it('fuses repeated overlapping same-realm realm:addPolygon claims into a single clean CW outer ring without intersections or holes', () => {
    let doc = createCleanBackdropDoc('same-realm-overlap-fusion');
    doc = createRealm(doc, {
      id: 'realm_iron',
      name: '铁关王国',
      color: '#C85A53',
      labelAnchor: [300, 300],
    });

    // Simulate 3 repeated overlapping magic-wand / polygon lasso additions (mixed CW/CCW raw rings)
    const ring1 = makeRectCW(100, 100, 300, 300); // area 40,000
    const ring2 = makeRectCCW(200, 140, 400, 340); // overlaps ring1 on [200..300] x [140..300]
    const ring3 = makeCircleRing(260, 250, 95, 28, false); // overlaps both ring1 and ring2

    doc = applyMutation(doc, {
      type: 'realm:addPolygon',
      realmId: 'realm_iron',
      ring: ring1,
      mode: 'append',
    }).document;
    doc = applyMutation(doc, {
      type: 'realm:addPolygon',
      realmId: 'realm_iron',
      ring: ring2,
      mode: 'append',
    }).document;
    doc = applyMutation(doc, {
      type: 'realm:addPolygon',
      realmId: 'realm_iron',
      ring: ring3,
      mode: 'append',
    }).document;

    expect(validateDocument(doc).ok).toBe(true);
    const scene = buildRenderScene(doc);
    const realm = scene.realms.find((r) => r.id === 'realm_iron')!;
    expect(realm).toBeDefined();

    // Must fuse cleanly into 1 polygon with 1 outer ring and 0 accidental holes
    expect(realm.polygons).toHaveLength(1);
    expect(realm.polygons[0]).toHaveLength(1);

    const outer = realm.polygons[0][0];
    expect(isClosedRing(outer)).toBe(true);
    expect(signedRingArea(outer)).toBeGreaterThan(0);
    expect(hasRingSelfIntersection(outer)).toBe(false);

    // Every overlap interior point must stay solid (no even-odd punch-out hole!)
    expect(pointInPolygonWithHoles([250, 220], realm.polygons[0])).toBe(true);
    expect(pointInPolygonWithHoles([150, 150], realm.polygons[0])).toBe(true);
    expect(pointInPolygonWithHoles([350, 290], realm.polygons[0])).toBe(true);

    // Area check: union of ring1 (40k) + ring2 (40k) - overlap (16k) = 64k plus small circle bulge
    const fusedArea = signedRingArea(outer);
    expect(fusedArea).toBeGreaterThan(64_000);
    expect(fusedArea).toBeLessThan(76_000);
  });

  it('preserves disjoint exclaves losslessly, merges bridged islands into one outer ring, and extracts CCW donut holes', () => {
    // 1. Disjoint exclaves -> exact vertex preservation (zero rasterization loss)
    const westIsland: Vec2[] = [
      [100.25, 100.5],
      [220.75, 100.5],
      [220.75, 220.5],
      [100.25, 220.5],
      [100.25, 100.5],
    ];
    const eastIsland: Vec2[] = [
      [500.125, 100.25],
      [620.625, 100.25],
      [620.625, 220.75],
      [500.125, 220.75],
      [500.125, 100.25],
    ];

    const disjointMerged = mergeRealmPolygons([[westIsland]], [eastIsland]);
    expect(disjointMerged).toHaveLength(2);
    // Exact fractional coordinates preserved untouched
    expect(disjointMerged[0][0]).toEqual(westIsland);
    expect(disjointMerged[1][0]).toEqual(eastIsland);
    expect(signedRingArea(disjointMerged[0][0])).toBeGreaterThan(0);
    expect(signedRingArea(disjointMerged[1][0])).toBeGreaterThan(0);

    // 2. Multi-island bridging -> a connecting bridge merges both islands into ONE clean outer ring
    const bridgeBar = makeRectCW(200, 140, 520, 180);
    const bridged = mergeRealmPolygons(disjointMerged, [bridgeBar]);
    expect(bridged).toHaveLength(1);
    expect(bridged[0]).toHaveLength(1);
    expect(isClosedRing(bridged[0][0])).toBe(true);
    expect(signedRingArea(bridged[0][0])).toBeGreaterThan(0);
    expect(hasRingSelfIntersection(bridged[0][0])).toBe(false);
    expect(pointInPolygonWithHoles([150, 160], bridged[0])).toBe(true);
    expect(pointInPolygonWithHoles([360, 160], bridged[0])).toBe(true);
    expect(pointInPolygonWithHoles([560, 160], bridged[0])).toBe(true);

    // 3. Donut ring -> closing a loop around empty space extracts 1 CW outer ring + 1 CCW inner hole
    const topBar = makeRectCW(100, 100, 400, 160);
    const bottomBar = makeRectCW(100, 340, 400, 400);
    const leftBar = makeRectCW(100, 140, 160, 360);
    const rightBar = makeRectCW(340, 140, 400, 360);

    let donut = mergeRealmPolygons([[topBar]], [bottomBar]);
    donut = mergeRealmPolygons(donut, [leftBar]);
    donut = mergeRealmPolygons(donut, [rightBar]);

    expect(donut).toHaveLength(1);
    expect(donut[0]).toHaveLength(2); // [outerCW, holeCCW]
    const [donutOuter, donutHole] = donut[0];
    expect(isClosedRing(donutOuter)).toBe(true);
    expect(isClosedRing(donutHole)).toBe(true);
    expect(signedRingArea(donutOuter)).toBeGreaterThan(0);
    expect(signedRingArea(donutHole)).toBeLessThan(0);
    expect(hasRingSelfIntersection(donutOuter)).toBe(false);
    expect(hasRingSelfIntersection(donutHole)).toBe(false);

    // Exact outer area ~ 300x300 = 90,000; hole area ~ 180x180 = 32,400
    expect(signedRingArea(donutOuter)).toBeGreaterThan(86_000);
    expect(signedRingArea(donutOuter)).toBeLessThan(94_000);
    expect(Math.abs(signedRingArea(donutHole))).toBeGreaterThan(29_000);
    expect(Math.abs(signedRingArea(donutHole))).toBeLessThan(36_000);

    // Donut center is genuinely hollow, while all 4 walls remain solid
    expect(pointInPolygonWithHoles([250, 250], donut[0])).toBe(false);
    expect(pointInPolygonWithHoles([250, 130], donut[0])).toBe(true);
    expect(pointInPolygonWithHoles([130, 250], donut[0])).toBe(true);
    expect(pointInPolygonWithHoles([370, 250], donut[0])).toBe(true);
    expect(pointInPolygonWithHoles([250, 370], donut[0])).toBe(true);
  });

  it('auto-subtracts unlocked neighbors by default, handles full engulfment, respects locked realms, and honors subtractOthers: false', () => {
    let doc = createCleanBackdropDoc('cross-realm-deoverlap');

    // Create 5 realms:
    // - realm_a: unlocked neighbor partially overlapped by realm_b
    // - realm_c: unlocked small neighbor completely engulfed by realm_b
    // - realm_d: locked neighbor overlapped by realm_b (must stay untouched!)
    // - realm_e: unlocked neighbor overlapped when subtractOthers: false (must stay untouched!)
    // - realm_b: active claiming realm
    doc = createRealm(doc, {
      id: 'realm_a',
      name: '晨星公国',
      color: '#4A7C9B',
      labelAnchor: [250, 250],
    });
    doc = createRealm(doc, {
      id: 'realm_c',
      name: '微光城邦',
      color: '#6E9460',
      labelAnchor: [440, 250],
      summary: '被吞并后仍保留元数据的城邦',
    });
    doc = createRealm(doc, {
      id: 'realm_d',
      name: '圣盾要塞国',
      color: '#C99746',
      labelAnchor: [700, 200],
      locked: true,
    });
    doc = createRealm(doc, {
      id: 'realm_e',
      name: '雾林自由邦',
      color: '#846699',
      labelAnchor: [700, 500],
    });
    doc = createRealm(doc, {
      id: 'realm_b',
      name: '赤炎帝国',
      color: '#C85A53',
      labelAnchor: [400, 250],
    });

    // Give initial geometries to A, C, D, E (non-overlapping with each other)
    doc = applyMutation(doc, {
      type: 'realm:addPolygon',
      realmId: 'realm_a',
      ring: makeRectCW(100, 100, 360, 400), // 260x300 = 78,000; initial anchor ~ (230, 250)
      mode: 'replace',
    }).document;
    doc = applyMutation(doc, {
      type: 'realm:addPolygon',
      realmId: 'realm_c',
      ring: makeRectCW(400, 210, 480, 290), // 80x80 = 6,400
      mode: 'replace',
    }).document;
    doc = applyMutation(doc, {
      type: 'realm:addPolygon',
      realmId: 'realm_d',
      ring: makeRectCW(600, 100, 800, 300), // locked!
      mode: 'replace',
    }).document;
    doc = applyMutation(doc, {
      type: 'realm:addPolygon',
      realmId: 'realm_e',
      ring: makeRectCW(600, 400, 800, 600),
      mode: 'replace',
    }).document;

    const preAnchorA = [...doc.layers.realms.find((r) => r.id === 'realm_a')!.labelAnchor] as Vec2;
    const preGeomD = structuredClone(doc.layers.realms.find((r) => r.id === 'realm_d')!.geometry);
    const preGeomE = structuredClone(doc.layers.realms.find((r) => r.id === 'realm_e')!.geometry);

    // 1. Default `subtractOthers` (omitted => true):
    //    Realm B claims [240..660] x [160..340], which:
    //    - carves the right-middle bay out of Realm A ([240..360] x [160..340], area 120*180 = 21,600)
    //    - completely engulfs Realm C ([400..480] x [210..290])
    //    - overlaps locked Realm D ([600..660] x [160..300]) -> MUST NOT carve D!
    const claimRes = applyMutation(doc, {
      type: 'realm:addPolygon',
      realmId: 'realm_b',
      ring: makeRectCW(240, 160, 660, 340),
      mode: 'append',
    });
    doc = claimRes.document;

    expect(validateDocument(doc).ok).toBe(true);
    expect(claimRes.affectedEntityIds).toContain('realm_b');
    expect(claimRes.affectedEntityIds).toContain('realm_a');
    expect(claimRes.affectedEntityIds).toContain('realm_c');
    expect(claimRes.affectedEntityIds).not.toContain('realm_d');

    const scene = buildRenderScene(doc);
    const renderedA = scene.realms.find((r) => r.id === 'realm_a')!;
    const renderedB = scene.realms.find((r) => r.id === 'realm_b')!;
    const renderedC = scene.realms.find((r) => r.id === 'realm_c')!;
    const docRealmA = doc.layers.realms.find((r) => r.id === 'realm_a')!;
    const docRealmC = doc.layers.realms.find((r) => r.id === 'realm_c')!;
    const docRealmD = doc.layers.realms.find((r) => r.id === 'realm_d')!;

    // Overlap between A and B must be virtually 0
    const overlapAB = estimateOverlapArea(renderedA.polygons, renderedB.polygons, [100, 100, 660, 400], 60);
    expect(overlapAB).toBeLessThan(600); // < ~0.8% of A's original area

    // Area of A reduced from 78,000 by ~21,600 -> ~56,400
    const remainingAreaA = netMultiPolygonArea(renderedA.polygons);
    expect(remainingAreaA).toBeGreaterThan(53_000);
    expect(remainingAreaA).toBeLessThan(60_000);

    // Realm A's labelAnchor was updated and now lies inside remaining Realm A (and outside B)
    expect(docRealmA.labelAnchor).not.toEqual(preAnchorA);
    expect(pointInMultiPolygon(docRealmA.labelAnchor, renderedA.polygons)).toBe(true);
    expect(pointInMultiPolygon(docRealmA.labelAnchor, renderedB.polygons)).toBe(false);

    // Realm C was completely engulfed: geometry cleared, metadata fully preserved
    expect(docRealmC).toBeDefined();
    expect(docRealmC.name).toBe('微光城邦');
    expect(docRealmC.summary).toBe('被吞并后仍保留元数据的城邦');
    expect(docRealmC.geometry).toBeUndefined();
    expect(renderedC.polygons).toHaveLength(0);

    // Locked Realm D is strictly untouched
    expect(docRealmD.geometry).toEqual(preGeomD);

    // 2. Explicit `subtractOthers: false` preserves overlap with unlocked Realm E
    const noSubtractRes = applyMutation(doc, {
      type: 'realm:addPolygon',
      realmId: 'realm_b',
      ring: makeRectCW(680, 440, 880, 560),
      mode: 'append',
      subtractOthers: false,
    });
    doc = noSubtractRes.document;

    expect(noSubtractRes.affectedEntityIds).toContain('realm_b');
    expect(noSubtractRes.affectedEntityIds).not.toContain('realm_e');
    expect(doc.layers.realms.find((r) => r.id === 'realm_e')!.geometry).toEqual(preGeomE);

    // Direct `subtractRealmOverlap` sanity: full engulfment returns `[]`
    const directSwallow = subtractRealmOverlap(
      [[makeRectCW(400, 210, 480, 290)]],
      [[makeRectCW(240, 160, 660, 340)]],
    );
    expect(directSwallow).toEqual([]);
  });

  it('exportToSvg uses fill-rule="nonzero" (and no fill-rule="evenodd") and canvasRenderer uses nonzero fill/clip', () => {
    let doc = createCleanBackdropDoc('svg-nonzero-check');
    doc = createRealm(doc, {
      id: 'realm_donut',
      name: '环海同盟',
      color: '#4F9389',
      labelAnchor: [250, 130],
    });
    doc = createRealm(doc, {
      id: 'realm_east',
      name: '东境王国',
      color: '#C85A53',
      labelAnchor: [620, 250],
    });

    // Build a donut polygon with an explicit CCW hole on realm_donut + a simple polygon on realm_east
    doc = applyMutation(doc, {
      type: 'realm:addPolygon',
      realmId: 'realm_donut',
      ring: makeRectCW(100, 100, 400, 400),
      holes: [makeRectCCW(180, 180, 320, 320)],
      mode: 'replace',
    }).document;
    doc = applyMutation(doc, {
      type: 'realm:addPolygon',
      realmId: 'realm_east',
      ring: makeRectCW(520, 150, 740, 350),
      mode: 'replace',
    }).document;

    const scene = buildRenderScene(doc);
    const svg = exportToSvg(scene, doc, getThemeTokens('tracing-overlay'));

    // Every realm <path> uses fill-rule="nonzero", and the entire SVG has zero fill-rule="evenodd"
    expect(svg).toContain('id="realm-realm_donut"');
    expect(svg).toContain('id="realm-realm_east"');
    expect(svg).toContain('fill-rule="nonzero"');
    expect(svg).not.toContain('fill-rule="evenodd"');

    // Verify canvasRenderer also passes 'nonzero' to ctx.fill and ctx.clip for realm polygons
    const fillRules: string[] = [];
    const clipRules: string[] = [];
    const noop = vi.fn();
    const spyCtx = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      globalAlpha: 1,
      filter: 'none',
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
      imageSmoothingEnabled: true,
      imageSmoothingQuality: 'high',
      save: noop,
      restore: noop,
      setTransform: noop,
      clearRect: noop,
      fillRect: noop,
      strokeRect: noop,
      rect: noop,
      roundRect: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      arc: noop,
      ellipse: noop,
      quadraticCurveTo: noop,
      bezierCurveTo: noop,
      setLineDash: noop,
      translate: noop,
      scale: noop,
      rotate: noop,
      drawImage: noop,
      createRadialGradient: () => ({ addColorStop: () => {} }),
      createLinearGradient: () => ({ addColorStop: () => {} }),
      createPattern: () => ({}),
      measureText: (txt: string) => ({ width: txt.length * 7 }),
      fillText: noop,
      strokeText: noop,
      fill: vi.fn((rule?: CanvasFillRule) => {
        if (typeof rule === 'string') fillRules.push(rule);
      }),
      clip: vi.fn((rule?: CanvasFillRule) => {
        if (typeof rule === 'string') clipRules.push(rule);
      }),
      stroke: noop,
    };

    const vp: ViewportTransform = {
      tx: 0,
      ty: 0,
      scale: 1,
      viewportWidth: 1600,
      viewportHeight: 1000,
    };

    renderSceneToContext(
      spyCtx as unknown as CanvasRenderingContext2D,
      scene,
      getThemeTokens('tracing-overlay'),
      {
        viewport: vp,
        visibility: {
          ...createDefaultLayerVisibility(),
          terrain: false,
          biomes: false,
          water: false,
          realms: true,
          settlements: false,
          routes: false,
          labels: false,
          annotations: false,
          grid: false,
          decorations: false,
        },
        backdropSource: {
          config: doc.view.backdrop!,
          overviewImage: { width: 3200, height: 2000 } as unknown as CanvasImageSource,
        },
      },
    );

    expect(fillRules.length).toBeGreaterThanOrEqual(2);
    expect(fillRules.every((r) => r === 'nonzero')).toBe(true);
    expect(clipRules.length).toBeGreaterThanOrEqual(2);
    expect(clipRules.every((r) => r === 'nonzero')).toBe(true);
  });

  it('createUndoManager restores both current realm and subtracted/engulfed neighbors in a single undo() step', () => {
    let baseDoc = createCleanBackdropDoc('undo-cross-realm-single-step');
    baseDoc = createRealm(baseDoc, {
      id: 'realm_alpha',
      name: '北境联邦',
      color: '#4A7C9B',
      labelAnchor: [220, 250],
    });
    baseDoc = createRealm(baseDoc, {
      id: 'realm_beta',
      name: '南境王国',
      color: '#C85A53',
      labelAnchor: [560, 250],
    });
    baseDoc = createRealm(baseDoc, {
      id: 'realm_gamma',
      name: '缓冲城邦',
      color: '#6E9460',
      labelAnchor: [410, 250],
    });

    baseDoc = applyMutation(baseDoc, {
      type: 'realm:addPolygon',
      realmId: 'realm_alpha',
      ring: makeRectCW(100, 120, 360, 380),
      mode: 'replace',
    }).document;
    baseDoc = applyMutation(baseDoc, {
      type: 'realm:addPolygon',
      realmId: 'realm_beta',
      ring: makeRectCW(480, 120, 700, 380),
      mode: 'replace',
    }).document;
    baseDoc = applyMutation(baseDoc, {
      type: 'realm:addPolygon',
      realmId: 'realm_gamma',
      ring: makeRectCW(380, 220, 440, 280),
      mode: 'replace',
    }).document;

    const beforeAlpha = structuredClone(baseDoc.layers.realms.find((r) => r.id === 'realm_alpha')!);
    const beforeBeta = structuredClone(baseDoc.layers.realms.find((r) => r.id === 'realm_beta')!);
    const beforeGamma = structuredClone(baseDoc.layers.realms.find((r) => r.id === 'realm_gamma')!);

    const undoManager = createUndoManager(baseDoc, 50);

    // Single cross-realm conquest mutation: Beta expands west, carving Alpha & engulfing Gamma
    const conquest = applyMutation(baseDoc, {
      type: 'realm:addPolygon',
      realmId: 'realm_beta',
      ring: makeRectCW(260, 170, 520, 330),
      mode: 'append',
      subtractOthers: true,
    });
    undoManager.push(conquest.document);

    // Confirm post-conquest mutations actually took effect
    const postAlpha = conquest.document.layers.realms.find((r) => r.id === 'realm_alpha')!;
    const postBeta = conquest.document.layers.realms.find((r) => r.id === 'realm_beta')!;
    const postGamma = conquest.document.layers.realms.find((r) => r.id === 'realm_gamma')!;
    expect(postAlpha.geometry).not.toEqual(beforeAlpha.geometry);
    expect(postBeta.geometry).not.toEqual(beforeBeta.geometry);
    expect(postGamma.geometry).toBeUndefined();

    // Single undo() must restore ALL THREE realms completely
    expect(undoManager.canUndo()).toBe(true);
    const undoneDoc = undoManager.undo();
    expect(undoneDoc).not.toBeNull();

    const restoredAlpha = undoneDoc!.layers.realms.find((r) => r.id === 'realm_alpha')!;
    const restoredBeta = undoneDoc!.layers.realms.find((r) => r.id === 'realm_beta')!;
    const restoredGamma = undoneDoc!.layers.realms.find((r) => r.id === 'realm_gamma')!;

    expect(restoredAlpha.geometry).toEqual(beforeAlpha.geometry);
    expect(restoredAlpha.labelAnchor).toEqual(beforeAlpha.labelAnchor);
    expect(restoredBeta.geometry).toEqual(beforeBeta.geometry);
    expect(restoredBeta.labelAnchor).toEqual(beforeBeta.labelAnchor);
    expect(restoredGamma.geometry).toEqual(beforeGamma.geometry);
    expect(restoredGamma.labelAnchor).toEqual(beforeGamma.labelAnchor);

    // Redo re-applies the exact conquest state
    const redoneDoc = undoManager.redo();
    expect(redoneDoc).not.toBeNull();
    expect(redoneDoc!.layers.realms.find((r) => r.id === 'realm_alpha')!.geometry).toEqual(
      postAlpha.geometry,
    );
    expect(redoneDoc!.layers.realms.find((r) => r.id === 'realm_beta')!.geometry).toEqual(
      postBeta.geometry,
    );
    expect(
      redoneDoc!.layers.realms.find((r) => r.id === 'realm_gamma')!.geometry,
    ).toBeUndefined();
  });
});
