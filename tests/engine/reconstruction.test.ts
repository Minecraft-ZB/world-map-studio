import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { readMapRaster } from '../../src/adapters/mapRaster';
import { coordinatePlan, indexGeographyFile, worldbookPlan } from '../../src/adapters/worldbook/reconstruction';
import { validateCommandPayload } from '../../src/integration/protocol';
import { parseDocumentJson, serializeDocument, type CoordinateGeography, type RenderScene } from '../../src/schema';
import { reconstructWorld } from '../../src/state/hooks/reconstructWorld';
import { normalizedElevationToMeters } from '../../src/engine/elevationScale';
import { buildRenderScene } from '../../src/engine/world/sceneBuilder';
import { pointInPolygon } from '../../src/engine/geometry';

const sample: CoordinateGeography = {
  width: 2000, height: 1200, spanWidthKm: 4500,
  anchors: [
    { name: '海岬', kind: 'polity', nx: .32, ny: .5 },
    { name: '茶省', kind: 'province', realm: '海岬', x: 750, y: 580 },
    { name: '明沙镇', parentName: '茶省', kind: 'town', x: 680, y: 560 },
    { name: '晴浦城', kind: 'capital', nx: .7432156, ny: .47, realm: '庭岚' },
    { name: '峡湾', kind: 'sea', nx: .55, ny: .48 },
    { name: '冰田', kind: 'snow', x: 680, y: 380 },
    { name: '离岛', kind: 'island', nx: .64, ny: .75 },
  ],
};

function checkSites(scene: RenderScene) {
  for (const s of scene.settlements) {
    const c = scene.cells[scene.mesh.findCell(...s.position)];
    expect(c.isLand && !c.isLake, s.name).toBe(true);
    expect(scene.landmasses.some(l => pointInPolygon(s.position, l.points)), s.name).toBe(true);
    expect(scene.lakes.some(l => pointInPolygon(s.position, l.points)), s.name).toBe(false);
    if (s.realmId) expect(c.realmId, s.name).toEqual(s.realmId);
  }
}

function fixtureMap() {
  const w = 400, h = 240, bytes = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const left = x > 66 && x < 217 && y > 43 && y < 210;
    const right = x > 223 && x < 356 && y > 36 && y < 146;
    const island = Math.hypot(x - 256, y - 180) < 17;
    bytes.set(left && y < 88 ? [246, 249, 246, 255] : left || right || island ?
      [97, 143, 98, 255] : [46, 102, 173, 255], 4 * (y * w + x));
  }
  return readMapRaster(w, h, bytes);
}

describe('从来源重建世界', () => {
  it('识别归属层级和同名冰原的方向，不凭地名数量建国', () => {
    const raw = JSON.stringify({ entries: {
      '1': {comment: '世界地图坐标', content: '- 白鹭联盟 [政权] (0.36, 0.51): 联盟'},
      '3': {comment: '地区坐标', content: [
        '白鹭联盟（5 处坐标锚点）:',
        '- 幽涧省 (0.3, 0.44): 西部行省',
        '- 雨松城（属 幽涧省） (0.36, 0.41): 省会城市',
        '- 竹溪镇（属 幽涧省） (0.32, 0.40): 林边的城镇',
        '- 千年冰原（北） (0.25, 0.10): 冰原',
        '- 千年冰原（南） (0.26, 0.19): 冰原',
      ].join('\n')},
    }});
    const { sites } = worldbookPlan(indexGeographyFile(raw, 'test.json'));
    expect(sites.filter(s => s.kind === 'polity').map(s => s.name)).toEqual(['白鹭联盟']);
    expect(sites.filter(s => s.kind === 'snow').map(s => s.name)).toEqual(['千年冰原（北）', '千年冰原（南）']);
    expect(sites.find(s => s.name === '竹溪镇')).toMatchObject({parentName: '幽涧省', realm: '白鹭联盟'});
  });

  it('独立城市条目优先于产粮等地貌描述', () => {
    const raw = JSON.stringify({entries: {
      '1': {comment:'地图坐标', content:'曦原省（1 处坐标锚点）:\n  - 橙麦原 (0.30,0.32): 产粮区'},
      '2': {comment:'[城市与街区]曦原省-橙麦原（农田聚落）', content:'橙麦原是聚落'},
    }});
    const plan = worldbookPlan(indexGeographyFile(raw, 'test.json'));
    expect(plan.sites[0]).toMatchObject({name:'橙麦原', kind:'city'});
  });

  it('接口与文件支持混合坐标，严格拒绝越界、歧义、重名和缺少宽高', () => {
    const viaFile = worldbookPlan(indexGeographyFile(JSON.stringify(sample), 'points.json'));
    expect(viaFile.sites).toEqual(coordinatePlan(sample).sites);
    expect(validateCommandPayload('map:generate', { seed: 'test', geography: sample }).ok).toBe(true);
    expect(validateCommandPayload('map:generate', { seed: 'legacy' }).ok).toBe(true);
    for (const anchors of [[], [{ name: 'a', x: 2, y: 0 }], [{ name: 'b', nx: 0, ny: 1.01 }],
      [{ name: 'c', nx: 0, ny: 0, x: 1, y: 1 }], Array(2).fill({ name: 'd', nx: .4, ny: .5 })]) {
      expect(validateCommandPayload('map:generate', { seed: 'test', geography: {anchors} }).ok).toBe(false);
    }
  });

  it.each([false, true])('同一组坐标可切换水系，存盘再开时保留选择与河道，原图=%s', art => {
    const plan = coordinatePlan(sample);
    const raster = art ? fixtureMap() : undefined;
    const runs = (['classic', 'relief'] as const).map(hydrologyModel => {
      const { document, scene } = reconstructWorld(plan, {
        seed: 'cliff', eraPreset: 'steam', raster, params: { hydrologyModel },
      });
      const saved = parseDocumentJson(serializeDocument(document, { minified: true }));
      if (!saved.ok) throw new Error(saved.errors[0].message);
      expect(saved.document.generator.params.hydrologyModel).toBe(hydrologyModel);
      const reopened = buildRenderScene(saved.document);
      expect(reopened.rivers.map(r => r.points)).toEqual(scene.rivers.map(r => r.points));
      return reopened;
    });
    expect(runs[0].settlements.map(s => s.position)).toEqual(runs[1].settlements.map(s => s.position));
    expect(runs[0].rivers.map(r => r.points)).not.toEqual(runs[1].rivers.map(r => r.points));
  }, 20000);

  it.each([false, true])('固定城市坐标，保留海峡、独立岛屿、低海拔冰原和归属，原图=%s', (art) => {
    const raster = art ? fixtureMap() : undefined;
    const plan = coordinatePlan(sample);
    const { document, scene } = reconstructWorld(plan, { seed: 'cliff', eraPreset: 'steam', raster });
    expect(scene.realms.map(r => r.name).sort()).toEqual(['庭岚', '海岬'].sort());
    expect(scene.realms.every(r => r.cellIds.length > 0)).toBe(true);
    expect(document.layers.provinces?.map(p => p.name)).toEqual(['茶省']);
    expect(document.layers.settlements).toHaveLength(2);
    expect(document.layers.settlements[0].realmId).toBe(scene.realms.find(r => r.name === '海岬')?.id);
    expect(document.layers.settlements[1].position).toEqual([.7432156 * 1600, .47 * 960]);
    expect(document.coordinateSystem.scale.unitsPerLogicalUnit).toBeCloseTo(4500 / 1600);
    const c = (nx: number, ny: number) => scene.cells[scene.mesh.findCell(nx * scene.width, ny * scene.height)];
    expect(c(.55, .48).isLand).toBe(false);
    expect(c(.55, .48).isLake).toBe(false);
    const ice = c(.34, 380 / 1200);
    expect(ice.biome).toBe('snow');
    expect(normalizedElevationToMeters(ice.elevation, scene.seaLevel)).toBeLessThan(1000);
    const coast = (x: number, y: number) => scene.landmasses.find(l =>
      pointInPolygon([x * scene.width, y * scene.height], l.points));
    expect(coast(.64, .75)).toBeDefined();
    expect(coast(.64, .75)).not.toBe(coast(.34, .48));
    if (art) {
      expect(coast(.34, .48)).not.toBe(coast(.74, .48));
      expect(c(.27, .24).biome).toBe('snow');
      expect(c(.10, .50).isLand).toBe(false);
    }
    checkSites(scene);
    const saved = parseDocumentJson(serializeDocument(document, { minified: true }));
    if (!saved.ok) throw new Error(saved.errors[0].message);
    const reopened = buildRenderScene(saved.document);
    expect(reopened.settlements.map(s => s.position)).toEqual(scene.settlements.map(s => s.position));
    checkSites(reopened);
    expect(reopened.cells[ice.cellId].biome).toBe('snow');
    expect(saved.document.extensions['wms.reconstruction'].anchors).toHaveLength(plan.sites.length);
    expect(saved.document.timeline.base.state.layers.settlements).toHaveLength(2);
  }, 20000);

  it('细墨线不能连起两岸，同时保留离岸小岛', () => {
    const w = 840, h = 360;
    const pixels = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const masses = y > 90 && y < 280 && ((x > 150 && x < 395) || (x > 430 && x < 645));
      const ink = x > 340 && x < 480 && Math.abs(y - 180) <= 2;
      const islet = Math.abs(x - 700) <= 2 && Math.abs(y - 170) <= 2;
      pixels.set(masses || ink || islet ? [95, 144, 97, 255] : [52, 95, 169, 255], (y * w + x) * 4);
    }
    const {groups} = readMapRaster(w, h, pixels);
    expect(groups![w * 180 + 300]).not.toBe(groups![w * 180 + 540]);
    expect(groups![w * 170 + 700]).toBeGreaterThan(0);
  });

  it('空图或矛盾坐标应报错，不能静默使用随机世界', () => {
    expect(() => readMapRaster(20, 20, new Uint8ClampedArray(1600))).toThrow();
    const x = { nx: .45, ny: .48 };
    const plan = coordinatePlan({anchors: [{name: '城', ...x}, {name: '洋', kind: 'sea', ...x}]});
    expect(() => reconstructWorld(plan, {seed:'clash'})).toThrow(/同一格/);
  });

  it.runIf(process.env.WMS_BOOK)('本地世界书按声明分配归属，不附带私有原文', () => {
    const input = indexGeographyFile(readFileSync(process.env.WMS_BOOK!, 'utf8'), 'local.json');
    const plan = worldbookPlan(input);
    const {scene} = reconstructWorld(plan, {seed:'emerald-crown-108', eraPreset:'steam'});
    const states = plan.sites.filter(s => s.kind === 'polity').map(s => s.name);
    expect(scene.realms.map(r => r.name)).toEqual(states);
    expect(scene.realms.every(r => r.cellIds.length)).toBe(true);
    checkSites(scene);
    for (const site of scene.settlements) {
      const point = plan.sites.find(s => s.name === site.name)!;
      expect(site.position).toEqual([point.nx * scene.width, point.ny * scene.height]);
      if (point.realm) expect(scene.realms.find(r => r.id === site.realmId)?.name).toBe(point.realm);
    }
  }, 30000);
});
