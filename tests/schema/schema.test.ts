import { describe, expect, it } from 'vitest';
import {
  CURRENT_SCHEMA_VERSION,
  DOCUMENT_FORMAT,
  canonicalizeDocument,
  createEmptyDocument,
  exportToGeoJSON,
  parseDocumentJson,
  sanitizeUnsafeObject,
  serializeDocument,
  validateDocument,
  validateOverlayPin,
  validateWorldMutation,
  type MapDocumentV1,
  type Vec2,
} from '../../src/schema';

function createSampleLivingWorldDoc(): MapDocumentV1 {
  const doc = createEmptyDocument({
    id: 'map_living_01',
    title: '埃尔登群岛',
    seed: 'avalon-42',
    themeId: 'parchment-fantasy',
    timestamp: '2026-01-01T00:00:00Z',
  });

  doc.meta.author = 'Community Author';
  doc.meta.tags = ['fantasy', 'living-world'];
  doc.overrides.cells['104'] = { elevationDelta: 0.15, biome: 'mountain' };
  doc.overrides.realmCells['104'] = 'rlm_northwatch';

  doc.layers.regions.push({
    id: 'reg_ash_peaks',
    name: '灰烬山脉',
    kind: 'mountain_range',
    labelAnchor: [640, 410],
    geometry: {
      type: 'LineString',
      coordinates: [
        [520, 380],
        [640, 410],
        [780, 460],
      ],
    },
    source: 'generated',
    extensions: {
      'example.lorebook': { dangerRating: 4 },
    },
  });

  doc.layers.realms.push({
    id: 'rlm_northwatch',
    name: '北境同盟',
    type: 'kingdom',
    color: '#4f6d7a',
    capitalId: 'stl_ironhold',
    labelAnchor: [700, 350],
    // Intentionally CW in screen coords (which becomes CCW/CW after Y-flip) to test RFC 7946 winding normalization
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [400, 200],
          [800, 200],
          [800, 500],
          [400, 500],
          [400, 200],
        ],
        // Interior hole ring
        [
          [500, 300],
          [600, 300],
          [600, 400],
          [500, 400],
          [500, 300],
        ],
      ],
    },
    source: 'edited',
    extensions: {
      'example.lorebook': { factionId: 'fac_northwatch', alignment: 'lawful' },
    },
  });

  doc.layers.settlements.push(
    {
      id: 'stl_ironhold',
      name: '铁堡',
      kind: 'capital',
      status: 'thriving',
      position: [800, 500],
      realmId: 'rlm_northwatch',
      importance: 5,
      population: 42000,
      summary: '扼守北境山口的要塞王都',
      source: 'edited',
      extensions: {
        'example.lorebook': {
          loreId: 'entry_ironhold_01',
          characterIds: ['char_elara', 'char_torin'],
          spoilerStage: 'act-1',
        },
      },
    },
    {
      id: 'stl_saltport',
      name: '盐港',
      kind: 'port',
      status: 'damaged',
      position: [1200, 750],
      realmId: 'rlm_northwatch',
      importance: 3,
      source: 'manual',
    },
  );

  doc.layers.routes.push({
    id: 'rte_north_rail',
    name: '北境蒸汽铁路',
    kind: 'railway',
    status: 'building',
    fromId: 'stl_ironhold',
    toId: 'stl_saltport',
    waypoints: [
      [800, 500],
      [1000, 620],
      [1200, 750],
    ],
    source: 'manual',
    extensions: {
      'example.railmod': { gaugeMm: 1435, electrified: false },
    },
  });

  doc.layers.annotations.push({
    id: 'ann_crater',
    kind: 'pin',
    text: '古代陨星坑',
    position: [1600, 1000],
    targetRef: null,
    style: { color: '#b45309', fontSize: 14 },
  });

  doc.timeline.snapshots.push({
    id: 'snap_ch01',
    label: '第一章：北境铁路动工',
    era: '新历 412 年春',
    createdAt: '2026-01-02T00:00:00Z',
    parentSnapshotId: 'base',
    state: {
      overrides: JSON.parse(JSON.stringify(doc.overrides)),
      layers: JSON.parse(JSON.stringify(doc.layers)),
    },
    extensions: {
      'example.chronicle': { chapterNumber: 1 },
    },
  });
  doc.timeline.activeSnapshotId = 'snap_ch01';
  doc.timeline.eventLog.push({
    id: 'evt_01',
    timestamp: '2026-01-02T00:00:00Z',
    era: '新历 412 年春',
    snapshotId: 'snap_ch01',
    actor: 'story-engine',
    summary: '盐港在海战中受损，北境铁路开始动工',
    mutation: {
      type: 'settlement:update',
      id: 'stl_saltport',
      patch: { status: 'damaged' },
    },
  });

  doc.extensionsUsed = ['example.lorebook', 'example.railmod', 'example.chronicle'];
  doc.extensions = {
    'example.lorebook': { worldId: 'world_elden_isles', era: 'first-age' },
  };

  return doc;
}

function signedArea2(ring: readonly [number, number][]): number {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[i + 1];
    sum += x1 * y2 - x2 * y1;
  }
  return sum;
}

describe('MapDocumentV1 schema validation & SemVer guards', () => {
  it('validates a complete Living World v1.0.0 document with zero warnings', () => {
    const doc = createSampleLivingWorldDoc();
    const res = validateDocument(doc);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.warnings).toHaveLength(0);
    expect(res.document.format).toBe(DOCUMENT_FORMAT);
    expect(res.document.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(res.document.coordinateSystem.width).toBe(1600);
    expect(res.document.coordinateSystem.height).toBe(1000);
    expect(res.document.timeline.snapshots).toHaveLength(1);
  });

  it('auto-backfills timeline when omitted from a minimal v1 document', () => {
    const doc = createEmptyDocument();
    const withoutTimeline: Record<string, unknown> = { ...doc };
    delete withoutTimeline.timeline;

    const res = validateDocument(withoutTimeline);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.document.timeline.base.id).toBe('base');
    expect(res.document.timeline.activeSnapshotId).toBe('base');
  });

  it('reports readable Chinese error on malformed JSON without throwing', () => {
    const res = parseDocumentJson('{ "format": "world-map-studio/document", broken }');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors[0].code).toBe('INVALID_JSON');
    expect(res.errors[0].message).toContain('JSON 语法损坏');
  });

  it('rejects documents with higher MAJOR schemaVersion to prevent downgrade overwrite', () => {
    const doc = createEmptyDocument();
    doc.schemaVersion = '2.0.0';

    const res = validateDocument(doc);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors[0].code).toBe('UNSUPPORTED_MAJOR_VERSION');
    expect(res.errors[0].message).toContain('2.0.0');
  });

  it('accepts higher MINOR schemaVersion with warning and preserves unknown fields & extensions', () => {
    const doc = createSampleLivingWorldDoc() as MapDocumentV1 & Record<string, unknown>;
    doc.schemaVersion = '1.4.0';
    doc.futureFeatureFlag = { enabled: true };

    const res = validateDocument(doc);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.warnings.some((w) => w.code === 'NEWER_MINOR_VERSION')).toBe(true);
    expect((res.document as unknown as Record<string, unknown>).futureFeatureFlag).toEqual({
      enabled: true,
    });
    expect(res.document.extensions['example.lorebook']).toEqual({
      worldId: 'world_elden_isles',
      era: 'first-age',
    });
  });

  it('falls back to parchment-fantasy with warning when themeId is unknown', () => {
    const raw = createEmptyDocument() as unknown as { view: { themeId: string } };
    raw.view.themeId = 'community-neon-99';

    const res = validateDocument(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.document.view.themeId).toBe('parchment-fantasy');
    expect(res.warnings.some((w) => w.code === 'UNKNOWN_THEME_FALLBACK')).toBe(true);
  });

  it('enforces reverse-DNS extension namespace keys and round-trips unknown extensions losslessly', () => {
    const doc = createSampleLivingWorldDoc();
    const serialized = serializeDocument(doc);
    const parsed = parseDocumentJson(serialized);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(canonicalizeDocument(parsed.document)).toEqual(canonicalizeDocument(doc));
    expect(parsed.document.layers.routes[0].extensions?.['example.railmod']).toEqual({
      gaugeMm: 1435,
      electrified: false,
    });

    // Invalid namespace (no dot) must be rejected
    const invalidExtDoc = createEmptyDocument();
    invalidExtDoc.extensions = { invalid_single_token: { foo: 1 } };
    const badRes = validateDocument(invalidExtDoc);
    expect(badRes.ok).toBe(false);
  });
});

describe('Security: prototype pollution sanitization & unsafe asset URL rejection', () => {
  it('strips __proto__, constructor, and prototype keys without polluting Object.prototype', () => {
    const base = createEmptyDocument();
    const maliciousJson = JSON.stringify(base).replace(
      '"extensions":{}',
      '"__proto__":{"wmsPolluted":true},"extensions":{"example.mod":{"constructor":{"prototype":{"wmsPolluted2":true}},"safe":42}}',
    );

    const parsed = parseDocumentJson(maliciousJson);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(({} as Record<string, unknown>).wmsPolluted).toBeUndefined();
    expect(({} as Record<string, unknown>).wmsPolluted2).toBeUndefined();
    expect(parsed.warnings.some((w) => w.code === 'PROTOTYPE_POLLUTION_STRIPPED')).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(parsed.document, '__proto__')).toBe(false);
    expect(parsed.document.extensions['example.mod']).toEqual({ safe: 42 });

    const directSanitized = sanitizeUnsafeObject(
      JSON.parse('{"__proto__":{"a":1},"prototype":{"b":2},"constructor":{"c":3},"ok":true}'),
    );
    expect(directSanitized.strippedPaths).toEqual(['__proto__', 'prototype', 'constructor']);
    expect(directSanitized.value).toEqual({ ok: true });
  });

  it('rejects javascript: URLs inside asset dataUrl fields', () => {
    const doc = createEmptyDocument();
    doc.assets['bad_icon'] = {
      id: 'bad_icon',
      mimeType: 'image/png',
      purpose: 'icon',
      dataUrl: 'javascript:alert(1)',
    };
    const res = validateDocument(doc);
    expect(res.ok).toBe(false);
  });
});

describe('Living World WorldMutation & TransientOverlayPin validation', () => {
  it('validates atomic mutations and world:batch payloads', () => {
    const batchResult = validateWorldMutation({
      type: 'world:batch',
      era: '新历 415 年秋',
      summary: '北境战役与跨海铁路修复',
      mutations: [
        {
          type: 'terrain:modify',
          mode: 'raise',
          center: [600, 420],
          radius: 80,
          delta: 0.18,
        },
        {
          type: 'route:create',
          route: {
            name: '东西蒸汽干线',
            kind: 'railway',
            status: 'active',
            fromId: 'stl_ironhold',
            toId: 'stl_saltport',
            autoPath: true,
          },
        },
        {
          type: 'territory:transfer',
          targetRealmId: 'rlm_northwatch',
          center: [900, 400],
          radius: 120,
          updateSettlements: true,
        },
        {
          type: 'realm:merge',
          sourceRealmId: 'rlm_old',
          targetRealmId: 'rlm_northwatch',
          newName: '大北境联合王国',
        },
      ],
    });

    expect(batchResult.ok).toBe(true);

    const invalidResult = validateWorldMutation({
      type: 'route:create',
      route: { name: '非法路线', kind: 'teleport_portal' },
    });
    expect(invalidResult.ok).toBe(false);
  });

  it('validates dynamic TransientOverlayPin with trajectory path', () => {
    const res = validateOverlayPin({
      id: 'pin_party_01',
      namespace: 'story.party',
      kind: 'party',
      label: '先遣调查团',
      position: [820, 490],
      pulse: true,
      path: [
        [800, 500],
        [820, 490],
        [910, 450],
      ],
    });
    expect(res.ok).toBe(true);
  });
});

describe('RFC 7946 GeoJSON exporter', () => {
  it('flips Y axis cleanly for mercator-friendly and full-world presets and enforces ring winding', () => {
    const doc = createSampleLivingWorldDoc();

    const mercator = exportToGeoJSON(doc, {
      preset: 'mercator-friendly',
      layers: ['realms', 'regions', 'routes', 'settlements', 'annotations', 'terrain'],
      landmassPolygons: [
        [
          [
            [0, 0] as Vec2,
            [1600, 0] as Vec2,
            [1600, 1000] as Vec2,
            [0, 1000] as Vec2,
          ],
        ],
      ],
    });

    expect(mercator.type).toBe('FeatureCollection');
    expect(mercator.bbox).toEqual([-60, -36, 60, 36]);

    // Settlement at exact logical center (800, 500) -> [0, 0]
    const ironhold = mercator.features.find((f) => f.id === 'stl_ironhold');
    expect(ironhold?.geometry).toEqual({ type: 'Point', coordinates: [0, 0] });
    expect(ironhold?.properties.status).toBe('thriving');

    // Annotation at bottom-right (1600, 1000) -> [60, -36] (Y-axis flipped!)
    const crater = mercator.features.find((f) => f.id === 'ann_crater');
    expect(crater?.geometry).toEqual({ type: 'Point', coordinates: [60, -36] });

    // Railway route exported with kind & status & extensions
    const rail = mercator.features.find((f) => f.id === 'rte_north_rail');
    expect(rail?.geometry.type).toBe('LineString');
    expect(rail?.properties.kind).toBe('railway');
    expect(rail?.properties.status).toBe('building');
    expect(rail?.properties.extensions).toEqual({
      'example.railmod': { gaugeMm: 1435, electrified: false },
    });

    // Realm polygon exterior ring MUST be CCW (> 0), interior hole MUST be CW (< 0), both closed
    const realm = mercator.features.find((f) => f.id === 'rlm_northwatch');
    expect(realm?.geometry.type).toBe('Polygon');
    if (realm?.geometry.type === 'Polygon') {
      const [exterior, hole] = realm.geometry.coordinates;
      expect(exterior[0]).toEqual(exterior[exterior.length - 1]);
      expect(hole[0]).toEqual(hole[hole.length - 1]);
      expect(signedArea2(exterior)).toBeGreaterThan(0);
      expect(signedArea2(hole)).toBeLessThan(0);
    }

    // Full-world preset mapping check
    const fullWorld = exportToGeoJSON(doc, {
      preset: 'full-world',
      layers: ['annotations'],
    });
    expect(fullWorld.features[0].geometry).toEqual({
      type: 'Point',
      coordinates: [180, -85],
    });
  });
});
