/**
 * World Map Studio — Architectural Interior Floorplan Test Suite
 * (`tests/engine/interior-floorplan.test.ts`)
 *
 * Verifies Route C-1: `'interior-floorplan'` replaces legacy Voronoi
 * `'child-skeleton'` islands with genuine architectural floorplans
 * (rooms, structural walls, doors/windows, stairs, pillars, furniture,
 * meter-scale bars, zero outdoor continents/oceans).
 */

import { describe, expect, it } from 'vitest';
import { buildRenderScene, getMapGenerator } from '../../src/engine';
import {
  INTERIOR_FLOORPLAN_GENERATOR_ID,
  buildInteriorFloorplanSpec,
  resolveInteriorArchetype,
} from '../../src/generators/interiorPlanGenerator';
import {
  validateDocument,
  type CityLandmarkCategory,
  type Vec2,
} from '../../src/schema';

function pointInPoly(pt: Vec2, poly: readonly Vec2[]): boolean {
  const [x, y] = pt;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    const intersect =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function polygonArea(poly: readonly Vec2[]): number {
  let sum = 0;
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(sum) * 0.5;
}

function assertAllFiniteInBounds(pt: Vec2, maxW: number, maxH: number): void {
  expect(Number.isFinite(pt[0])).toBe(true);
  expect(Number.isFinite(pt[1])).toBe(true);
  expect(pt[0]).toBeGreaterThanOrEqual(0);
  expect(pt[0]).toBeLessThanOrEqual(maxW);
  expect(pt[1]).toBeGreaterThanOrEqual(0);
  expect(pt[1]).toBeLessThanOrEqual(maxH);
}

describe('Route C-1: Architectural Interior Floorplan Generator', () => {
  it('registers interior-floorplan plugin on the engine registry', () => {
    const plugin = getMapGenerator(INTERIOR_FLOORPLAN_GENERATOR_ID);
    expect(plugin).toBeDefined();
    expect(plugin!.supportedScales).toContain('interior');
    expect(plugin!.supportedZKinds).toContain('floor');
  });

  const cases: Array<{
    name: string;
    category: CityLandmarkCategory;
    expectedArchetype: string;
    minRooms: number;
    expectedRoomKind: string;
  }> = [
    { name: '晨曦王宫', category: 'palace', expectedArchetype: 'palace', minRooms: 9, expectedRoomKind: 'throne_room' },
    { name: '星辰大教堂', category: 'cathedral', expectedArchetype: 'cathedral', minRooms: 8, expectedRoomKind: 'nave' },
    { name: '老橡木酒馆', category: 'tavern', expectedArchetype: 'tavern', minRooms: 8, expectedRoomKind: 'bar' },
    { name: '皇家图书馆', category: 'library', expectedArchetype: 'academy', minRooms: 6, expectedRoomKind: 'reading_rotunda' },
    { name: '铁壁卫戍兵营', category: 'guardhouse', expectedArchetype: 'fortress', minRooms: 6, expectedRoomKind: 'barracks' },
    { name: '冒险者公会大厅', category: 'adventurer_guild', expectedArchetype: 'market', minRooms: 6, expectedRoomKind: 'market_hall' },
    { name: '暗渠黑市', category: 'black_market', expectedArchetype: 'market', minRooms: 6, expectedRoomKind: 'market_hall' },
    { name: '灰烬铁匠铺', category: 'smith', expectedArchetype: 'smith', minRooms: 5, expectedRoomKind: 'workshop' },
    { name: '圣光医馆', category: 'hospital', expectedArchetype: 'hospital', minRooms: 5, expectedRoomKind: 'workshop' },
  ];

  it.each(cases)(
    'generates valid architectural floorplan for $name ($category) with zero outdoor Voronoi islands',
    ({ name, category, expectedArchetype, minRooms, expectedRoomKind }) => {
      const resolved = resolveInteriorArchetype(name, category);
      expect(resolved.archetype).toBe(expectedArchetype);

      const plugin = getMapGenerator(INTERIOR_FLOORPLAN_GENERATOR_ID)!;
      const doc = plugin.generate({
        seed: `fp-${category}`,
        title: `${name}室内平面`,
        scaleKind: 'interior',
        cityBlueprint: {
          title: name,
          stackMode: 'single',
          tiers: [{ id: 'floor-1f', zIndex: 0, label: '一层', shortCode: '1F' }],
          landmarks: [{ id: `lm-${category}`, name, category, tierId: 'floor-1f', size: 'large' }],
          namedStreets: [],
        },
      });

      // Strict schema validation
      const validation = validateDocument(doc);
      expect(validation.ok, validation.ok ? '' : validation.errors[0]?.message).toBe(true);

      // Meter-scale interior settings & zero outdoor Voronoi/ocean bleed
      expect(doc.scaleKind).toBe('interior');
      expect(doc.coordinateSystem.scale.units).toBe('m');
      expect(doc.coordinateSystem.scale.unitsPerLogicalUnit).toBeGreaterThan(0);
      expect(doc.coordinateSystem.scale.unitsPerLogicalUnit).toBeLessThan(1);
      expect(doc.view.layerVisibility.biomes).toBe(false);
      expect(doc.view.layerVisibility.water).toBe(false);
      expect(doc.view.layerVisibility.terrain).toBe(false);
      expect(doc.view.layerVisibility.realms).toBe(false);
      expect(doc.layers.regions).toHaveLength(0);
      expect(doc.layers.realms).toHaveLength(0);
      expect(doc.layers.settlements).toHaveLength(0);
      expect(doc.layers.routes).toHaveLength(0);

      // Scene pipeline carries interiorPlan transparently
      const scene = buildRenderScene(doc);
      const plan = scene.streetLayout?.interiorPlan;
      expect(plan).toBeDefined();
      if (!plan) return;

      const W = doc.coordinateSystem.width;
      const H = doc.coordinateSystem.height;
      expect(plan.widthMeters).toBeGreaterThanOrEqual(24);
      expect(plan.widthMeters).toBeLessThanOrEqual(100);
      expect(plan.rooms.length).toBeGreaterThanOrEqual(minRooms);
      expect(plan.rooms.some((r) => r.kind === expectedRoomKind)).toBe(true);

      // Every room has valid geometry, positive area, and bounds
      for (const room of plan.rooms) {
        expect(room.polygon.length).toBeGreaterThanOrEqual(4);
        expect(polygonArea(room.polygon)).toBeGreaterThan(100);
        expect(room.areaSqm).toBeGreaterThan(0);
        for (const pt of room.polygon) assertAllFiniteInBounds(pt, W, H);
      }

      // Zero empty functional rooms (every non-corridor/stairwell room holds furniture)
      for (const room of plan.rooms) {
        if (room.kind === 'corridor' || room.kind === 'stairwell') continue;
        const hasFurniture = plan.furniture.some(
          (f) => f.roomId === room.id || pointInPoly(f.position, room.polygon),
        );
        expect(hasFurniture, `${name}: room "${room.name}" (${room.kind}) should not be empty`).toBe(true);
      }

      // Structural exterior + interior walls (exterior thicker than interior)
      const extWalls = plan.walls.filter((w) => w.isExterior);
      const intWalls = plan.walls.filter((w) => !w.isExterior);
      expect(extWalls.length).toBeGreaterThanOrEqual(4);
      expect(intWalls.length).toBeGreaterThanOrEqual(3);
      expect(extWalls[0].thickness).toBeGreaterThan(intWalls[0].thickness);
      for (const w of plan.walls) {
        assertAllFiniteInBounds(w.from, W, H);
        assertAllFiniteInBounds(w.to, W, H);
      }

      // Doors/arches + windows + stairs
      expect(plan.openings.some((o) => o.kind === 'door' || o.kind === 'double_door')).toBe(true);
      expect(plan.openings.some((o) => o.kind === 'window')).toBe(true);
      expect(plan.stairs.length).toBeGreaterThanOrEqual(1);
    },
  );

  it('infers archetypes from title alone when cityBlueprint is absent and handles house fallback', () => {
    expect(resolveInteriorArchetype('绯红王宫室内平面').archetype).toBe('palace');
    expect(resolveInteriorArchetype('圣白修道院').archetype).toBe('cathedral');
    expect(resolveInteriorArchetype('海港旅店').archetype).toBe('tavern');
    expect(resolveInteriorArchetype('苍穹魔导学院').archetype).toBe('academy');
    expect(resolveInteriorArchetype('城北哨所').archetype).toBe('fortress');
    expect(resolveInteriorArchetype('商会总行').archetype).toBe('market');
    expect(resolveInteriorArchetype('老王家铁匠铺').archetype).toBe('smith');
    expect(resolveInteriorArchetype('巷尾诊所').archetype).toBe('hospital');
    expect(resolveInteriorArchetype('普通民居').archetype).toBe('house');

    const house = buildInteriorFloorplanSpec({ seed: 'fp-house', buildingName: '普通民居' });
    expect(house.rooms.length).toBeGreaterThanOrEqual(5);
    expect(house.walls.length).toBeGreaterThanOrEqual(8);
    expect(house.furniture.length).toBeGreaterThanOrEqual(5);

    const blackMarket = buildInteriorFloorplanSpec({
      seed: 'fp-bm',
      buildingName: '暗渠黑市',
      landmarkCategory: 'black_market',
    });
    expect(blackMarket.stairs[0]?.leadsTo).toBe('down');
  });
});
