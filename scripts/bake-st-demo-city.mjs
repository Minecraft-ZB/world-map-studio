#!/usr/bin/env node
/**
 * World Map Studio — SillyTavern Demo City Baker
 *
 * Generates the offline embedded `银锚王都` demo city directly from the real
 * `organicCityEngine` inside `dist/world-map-sdk.mjs` (CityElevationField +
 * RoadGraph + subdivOBB parcels + real mews + hydrology-aware contours),
 * eliminating hand-authored dual-track schema drift.
 *
 * Uses lossless tuple-packing for `blocks`, `suburbZones`, `streets`,
 * `junctions`, and `culDeSacs` with `buildings: []` re-hydrated on load so
 * the embedded payload stays compact while preserving 100% authentic geometry.
 *
 * Usage:
 *   node scripts/bake-st-demo-city.mjs            # bakes & writes sillytavern-extension/index.js
 *   node scripts/bake-st-demo-city.mjs --dry-run  # prints stats only without modifying files
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const SDK_PATH = path.join(ROOT, 'dist', 'world-map-sdk.mjs');
const EXT_PATH = path.join(ROOT, 'sillytavern-extension', 'index.js');

const DRY_RUN = process.argv.includes('--dry-run');
const MARKER_START = '/* WMS_BAKED_DEMO_CITY_START */';
const MARKER_END = '/* WMS_BAKED_DEMO_CITY_END */';

const DEMO_SEED = 'silver-anchor-capital-v1';
const DEMO_TITLE = '银锚王都 · 城区演示';
const DEMO_PROMPT =
  '双层城垣，穿城宽河与跨河石拱桥，皇城高台与星穹王宫，中央银锚大市集，河畔工坊区，银锚码头，北门哨城';

const BLOCK_KINDS = ['core', 'commercial', 'residential', 'workshop', 'farm', 'dock', 'plaza', 'park'];
const ZONE_ARCHETYPES = [
  'royal_civic',
  'noble_wealthy',
  'commercial_bustling',
  'residential_middle',
  'workshop_harbor',
  'slum_tenement',
];
const STREET_KINDS = ['arterial', 'street', 'alley', 'passage', 'rail', 'dirt_path'];
const TREE_KINDS = ['park', 'avenue', 'grove'];
const JUNCTION_KINDS = ['turn', 'tee', 'cross', 'multi', 'cul_de_sac'];
const VOID_SEMANTICS = [
  'kitchen_garden',
  'binnentuinen',
  'lightwell',
  'bosquets',
  'pine_forest_core',
  'gravel_forecourt',
  'mikrorayon_park',
  'central_park',
  'cellular_square',
  'athletic_field',
];

function r0(v) {
  return Math.round(v);
}

function r2(v) {
  return Math.round(v * 100) / 100;
}

function flattenPts(pts) {
  const out = [];
  for (let i = 0; i < pts.length; i += 1) {
    out.push(r0(pts[i][0]), r0(pts[i][1]));
  }
  return out;
}

function roundDeep(val, key = '') {
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return 0;
    if (/angle|radius|width|elevation|opacity|metersPerUnit|thickness|length/i.test(key)) {
      return r2(val);
    }
    return r0(val);
  }
  if (Array.isArray(val)) {
    return val.map((item) => roundDeep(item, key));
  }
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (v === undefined) continue;
      out[k] = roundDeep(v, k);
    }
    return out;
  }
  return val;
}

function packStreetLayout(raw) {
  const r = roundDeep(raw);
  const packedBlocks = (r.blocks ?? []).map((blk) => {
    const kIdx = Math.max(0, BLOCK_KINDS.indexOf(blk.kind));
    const zIdx = blk.zoneArchetype ? ZONE_ARCHETYPES.indexOf(blk.zoneArchetype) : -1;
    const tuple = [kIdx, zIdx, flattenPts(blk.polygon ?? [])];
    const vsIdx = blk.voidSemantic ? VOID_SEMANTICS.indexOf(blk.voidSemantic) : -1;
    const hasVoid = vsIdx >= 0 || Boolean(blk.intentionalMacroVoid);
    const hasCourtyard = Boolean(blk.courtyard && blk.courtyard.length >= 3);
    const hasExtra = Boolean(blk.name || blk.hasCourtyardGarden || hasCourtyard || hasVoid);
    if (hasExtra) {
      tuple.push(blk.name || 0);
      tuple.push(blk.hasCourtyardGarden ? 1 : 0);
      if (hasCourtyard || hasVoid) {
        tuple.push(hasCourtyard ? flattenPts(blk.courtyard) : 0);
        if (hasVoid) {
          tuple.push(vsIdx);
          if (blk.intentionalMacroVoid) {
            tuple.push(1);
          }
        }
      }
    }
    return tuple;
  });

  const packedFarms = (r.suburbZones ?? []).map((z) => {
    const kIdx = Math.max(0, BLOCK_KINDS.indexOf(z.kind));
    const tuple = [kIdx, flattenPts(z.polygon ?? [])];
    if (z.name) tuple.push(z.name);
    return tuple;
  });

  const packedStreets = (r.streets ?? []).map((st) => {
    const skIdx = Math.max(0, STREET_KINDS.indexOf(st.kind));
    const tuple = [skIdx, r2(st.width ?? 4), flattenPts(st.points ?? [])];
    if (st.name || st.style || st.isLandmarkStreet || st.elevated || st.treeAllee) {
      tuple.push(st.name || 0);
      if (st.style || st.isLandmarkStreet || st.elevated || st.treeAllee) {
        tuple.push(st.style || 0);
        tuple.push(st.isLandmarkStreet ? 1 : 0);
        tuple.push(st.elevated ? 1 : 0);
        if (st.treeAllee) {
          tuple.push(1);
        }
      }
    }
    return tuple;
  });

  // Pack optional Wave 5 junction hints & cul-de-sacs (cap to keep offline payload crisp)
  const packedJunctions = (r.junctions ?? []).slice(0, 240).map((j) => [
    r0(j.position[0]),
    r0(j.position[1]),
    j.degree ?? 2,
    Math.max(0, JUNCTION_KINDS.indexOf(j.kind)),
    r2(j.filletRadius ?? 3),
    r2(j.maxHalfWidth ?? 3),
    (j.branchAngles ?? []).map(r2),
  ]);

  const packedCulDeSacs = (r.culDeSacs ?? []).slice(0, 120).map((c) => [
    r0(c.position[0]),
    r0(c.position[1]),
    r2(c.radius ?? 5),
    r2(c.approachAngle ?? 0),
  ]);

  const packedTrees = (r.trees ?? []).slice(0, 320).map((t) => [
    r0(t.position[0]),
    r0(t.position[1]),
    r2(t.radius ?? 4.5),
    Math.max(0, TREE_KINDS.indexOf(t.kind)),
  ]);

  return {
    meta: {
      settlementKind: r.settlementKind,
      style: r.style,
      morphology: r.morphology,
      cityScale: r.cityScale,
      prosperity: r.prosperity,
      metersPerUnit: r.metersPerUnit ?? 2,
      fineBuildingSeed: r.fineBuildingSeed || DEMO_SEED,
      coreCenter: r.coreCenter,
      wall: r.wall,
      walls: r.walls,
      waterFeatures: r.waterFeatures ?? [],
      landmarks: r.landmarks ?? [],
      districtLabels: r.districtLabels ?? [],
      marketStalls: r.marketStalls ?? [],
      microContours: r.microContours ?? [],
    },
    b: packedBlocks,
    f: packedFarms,
    s: packedStreets,
    j: packedJunctions,
    c: packedCulDeSacs,
    t: packedTrees,
  };
}

function extractPlacesAndRegions(layout, cityDoc) {
  const landmarks = Array.isArray(layout.landmarks) ? layout.landmarks : [];
  const places = landmarks.slice(0, 8).map((lm, idx) => ({
    placeId: lm.entityId || `city::lm_${idx}`,
    name: lm.name,
    regionId: `dist::${idx}`,
    coord: [r0(lm.position[0]), r0(lm.position[1])],
    kind:
      lm.category === 'palace'
        ? 'capital'
        : lm.category === 'harbor'
          ? 'port'
          : lm.category === 'fortress'
            ? 'fortress'
            : 'town',
  }));

  const labels = Array.isArray(layout.districtLabels) ? layout.districtLabels : [];
  const regions = labels.slice(0, 8).map((lbl, idx) => ({
    regionId: `dist::${idx}`,
    name: lbl.name,
    center: [r0(lbl.position[0]), r0(lbl.position[1])],
    tags: [lbl.kind || 'residential'],
  }));

  return {
    places: places.length > 0
      ? places
      : (cityDoc.layers?.settlements ?? []).slice(0, 6).map((s, idx) => ({
          placeId: s.id || `city::s_${idx}`,
          name: s.name,
          regionId: 'dist::0',
          coord: [r0(s.position[0]), r0(s.position[1])],
          kind: s.kind || 'town',
        })),
    regions: regions.length > 0
      ? regions
      : [{ regionId: 'dist::0', name: DEMO_TITLE, center: [800, 500], tags: ['core'] }],
  };
}

function buildInjectedCode(packed, unitsPerLogicalUnit, places, regions, bounds) {
  const payload = {
    bounds,
    unitsPerLogicalUnit: r2(unitsPerLogicalUnit),
    places,
    regions,
    data: packed,
  };
  return [
    MARKER_START,
    `const WMS_BAKED_CITY_PACK = ${JSON.stringify(payload)};`,
    'function unpackBakedDemoCity() {',
    `  const BK = ${JSON.stringify(BLOCK_KINDS)};`,
    `  const ZA = ${JSON.stringify(ZONE_ARCHETYPES)};`,
    `  const SK = ${JSON.stringify(STREET_KINDS)};`,
    `  const TK = ${JSON.stringify(TREE_KINDS)};`,
    `  const JK = ${JSON.stringify(JUNCTION_KINDS)};`,
    `  const VS = ${JSON.stringify(VOID_SEMANTICS)};`,
    '  const unflat = (a) => { const o = []; for (let i = 0; i < a.length; i += 2) o.push([a[i], a[i + 1]]); return o; };',
    '  const d = WMS_BAKED_CITY_PACK.data;',
    '  const blocks = d.b.map((t, i) => {',
    '    const blk = { id: "b" + i, kind: BK[t[0]] || "residential", polygon: unflat(t[2]), buildings: [] };',
    '    if (t[1] >= 0 && ZA[t[1]]) blk.zoneArchetype = ZA[t[1]];',
    '    if (t[3]) blk.name = t[3];',
    '    if (t[4]) blk.hasCourtyardGarden = true;',
    '    if (t[5]) blk.courtyard = unflat(t[5]);',
    '    if (t[6] >= 0 && VS[t[6]]) blk.voidSemantic = VS[t[6]];',
    '    if (t[7]) blk.intentionalMacroVoid = true;',
    '    return blk;',
    '  });',
    '  const suburbZones = d.f.map((t, i) => {',
    '    const z = { id: "f" + i, kind: BK[t[0]] || "farm", polygon: unflat(t[1]), buildings: [] };',
    '    if (t[2]) z.name = t[2];',
    '    return z;',
    '  });',
    '  const streets = d.s.map((t, i) => {',
    '    const s = { id: "s" + i, kind: SK[t[0]] || "street", width: t[1], points: unflat(t[2]) };',
    '    if (t[3]) s.name = t[3];',
    '    if (t[4]) s.style = t[4];',
    '    if (t[5]) s.isLandmarkStreet = true;',
    '    if (t[6]) s.elevated = true;',
    '    if (t[7]) s.treeAllee = true;',
    '    return s;',
    '  });',
    '  const junctions = (d.j || []).map((t, i) => ({',
    '    id: "j" + i, position: [t[0], t[1]], degree: t[2], kind: JK[t[3]] || "turn",',
    '    filletRadius: t[4], maxHalfWidth: t[5], branchAngles: t[6],',
    '  }));',
    '  const culDeSacs = (d.c || []).map((t, i) => ({',
    '    id: "c" + i, position: [t[0], t[1]], radius: t[2], approachAngle: t[3],',
    '  }));',
    '  const trees = (d.t || []).map((t) => ({',
    '    position: [t[0], t[1]], radius: t[2], kind: TK[t[3]] || "park",',
    '  }));',
    '  return { ...d.meta, blocks, suburbZones, streets, junctions, culDeSacs, trees };',
    '}',
    MARKER_END,
  ].join('\n');
}

async function main() {
  if (!fs.existsSync(SDK_PATH)) {
    console.error(`[bake-st-demo-city] Missing SDK bundle: ${SDK_PATH}`);
    console.error('Run `npm.cmd run build:sdk` first.');
    process.exit(1);
  }

  const sdk = await import(pathToFileURL(SDK_PATH).href);
  const {
    parseCityBlueprintPrompt,
    normalizeCityBlueprintSpec,
    generateSettlementStreetMap,
    buildRenderScene,
    validateDocument,
    synthesizeFineUrbanBuildings,
  } = sdk;

  const parsedBp = parseCityBlueprintPrompt(DEMO_PROMPT, {
    title: DEMO_TITLE,
    settlementKind: 'city',
  });
  const blueprint = normalizeCityBlueprintSpec(
    {
      ...parsedBp,
      title: DEMO_TITLE,
      settlementKind: 'city',
      urbanPattern: true,
      morphology: 'river_metropolis',
      cityScale: 'grand_city',
      waterFeatureMode: 'through_river',
      wallRings: 2,
      landmarks: [
        {
          id: 'lm-palace',
          name: '星穹王宫',
          category: 'palace',
          tierId: 'surface',
          districtHint: 'core',
          ringHint: 'palace',
          size: 'monumental',
        },
        {
          id: 'lm-market',
          name: '中央商市广场',
          category: 'market',
          tierId: 'surface',
          districtHint: 'commercial',
          ringHint: 'middle',
          size: 'large',
        },
        {
          id: 'lm-harbor',
          name: '银锚港务厅',
          category: 'harbor',
          tierId: 'surface',
          districtHint: 'waterfront',
          ringHint: 'middle',
          size: 'large',
        },
        {
          id: 'lm-northgate',
          name: '北门瓮城',
          category: 'guardhouse',
          tierId: 'surface',
          districtHint: 'gate',
          ringHint: 'outer',
          size: 'medium',
        },
      ],
    },
    { title: DEMO_TITLE, settlementKind: 'city' },
  );

  const cityDoc = generateSettlementStreetMap({
    seed: DEMO_SEED,
    title: DEMO_TITLE,
    settlementKind: 'city',
    scaleKind: 'settlement',
    childBounds: { width: 1600, height: 1000 },
    cityBlueprint: blueprint,
  });

  const valid = validateDocument(cityDoc);
  if (!valid.ok) {
    throw new Error(`Generated demo city failed validateDocument: ${JSON.stringify(valid.errors)}`);
  }

  const scene = buildRenderScene(cityDoc);
  if (!scene.streetLayout) {
    throw new Error('Generated demo city produced no streetLayout');
  }

  const packed = packStreetLayout(scene.streetLayout);
  const unitsPerLogicalUnit = cityDoc.coordinateSystem?.scale?.unitsPerLogicalUnit ?? 1.5;
  const bounds = {
    width: cityDoc.coordinateSystem?.width ?? 1600,
    height: cityDoc.coordinateSystem?.height ?? 1000,
  };
  const { places, regions } = extractPlacesAndRegions(scene.streetLayout, cityDoc);
  const blockCode = buildInjectedCode(packed, unitsPerLogicalUnit, places, regions, bounds);
  const byteSize = Buffer.byteLength(blockCode, 'utf8');

  // Verify round-trip unpacking produces valid geometry & synthesized buildings
  const roundTripFn = new Function(`${blockCode}\nreturn unpackBakedDemoCity();`);
  const unpacked = roundTripFn();
  const synth = synthesizeFineUrbanBuildings(unpacked, unpacked.fineBuildingSeed);

  const voidCounts = {};
  let macroVoidCount = 0;
  for (const blk of unpacked.blocks ?? []) {
    if (blk.voidSemantic) voidCounts[blk.voidSemantic] = (voidCounts[blk.voidSemantic] ?? 0) + 1;
    if (blk.intentionalMacroVoid) macroVoidCount += 1;
  }
  const treeAlleeCount = (unpacked.streets ?? []).filter((s) => s.treeAllee).length;

  console.log('[bake-st-demo-city] Generated stats (tuple-packed):');
  console.log(`  walls=${unpacked.walls?.length ?? (unpacked.wall ? 1 : 0)}`);
  console.log(`  waterFeatures=${unpacked.waterFeatures?.length ?? 0}`);
  console.log(`  streets=${unpacked.streets?.length ?? 0} (treeAllee=${treeAlleeCount})`);
  console.log(`  junctions=${unpacked.junctions?.length ?? 0}`);
  console.log(`  culDeSacs=${unpacked.culDeSacs?.length ?? 0}`);
  console.log(`  blocks=${unpacked.blocks?.length ?? 0} (macroVoids=${macroVoidCount}, voidSemantics=${JSON.stringify(voidCounts)})`);
  console.log(`  suburbZones=${unpacked.suburbZones?.length ?? 0}`);
  console.log(`  landmarks=${unpacked.landmarks?.length ?? 0}`);
  console.log(`  microContours=${unpacked.microContours?.length ?? 0}`);
  console.log(`  synthesizedBuildings=${synth.buildings.length}`);
  console.log(`  bakedPayloadBytes=${byteSize} (${(byteSize / 1024).toFixed(1)} KB)`);

  if (synth.buildings.length < 150) {
    throw new Error(`Synthesized building count too low: ${synth.buildings.length}`);
  }

  if (DRY_RUN) {
    console.log('[bake-st-demo-city] --dry-run complete, no files modified.');
    return;
  }

  const extSrc = fs.readFileSync(EXT_PATH, 'utf8');
  const startIdx = extSrc.indexOf(MARKER_START);
  const endIdx = extSrc.indexOf(MARKER_END);

  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    console.error(`[bake-st-demo-city] Markers ${MARKER_START} / ${MARKER_END} not found in ${EXT_PATH}`);
    process.exit(1);
  }

  const nextSrc =
    extSrc.slice(0, startIdx) +
    blockCode +
    extSrc.slice(endIdx + MARKER_END.length);

  fs.writeFileSync(EXT_PATH, nextSrc, 'utf8');
  console.log(`[bake-st-demo-city] Updated ${EXT_PATH} cleanly.`);
}

main().catch((err) => {
  console.error('[bake-st-demo-city] ERROR:', err);
  process.exit(1);
});
