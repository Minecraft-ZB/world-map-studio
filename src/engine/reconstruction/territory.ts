import type { MapDocumentV1, RealmEntity, RealmType, RenderScene, Vec2 } from '../../schema';
import { MinHeap } from '../heap';
import { assembleMultiPolygon, dist, extractBoundaryRings } from '../geometry';
import { REALM_COLOR_PALETTE } from '../utils';
import { isSettlement } from './terrain';
import type { GeographySite } from './types';

export type LocatedSite = GeographySite & { position: Vec2 };

function stateType(name: string): RealmType {
  if (/帝国|皇朝|empire/i.test(name)) return 'empire';
  if (/共和国|republic/i.test(name)) return 'republic';
  if (/联邦|联盟|盟约|union|federation/i.test(name)) return 'federation';
  if (/城邦|city.state/i.test(name)) return 'city_state';
  if (/教团|教国|圣国|order/i.test(name)) return 'order';
  return 'kingdom';
}

/** Grow from the country's own settlements and regions. Water is impassable.
 * Unaffiliated regions can remain independent, even if they sit near a capital. */
function spread(scene: RenderScene, seeds: Map<number, string>, allowed: (id: number) => boolean) {
  const heap = new MinHeap();
  const owner = new Map(seeds);
  const cost = new Float64Array(scene.cells.length).fill(Infinity);
  const done = new Uint8Array(scene.cells.length);
  for (const id of seeds.keys()) { cost[id] = 0; heap.push(id, 0); }
  while (heap.size) {
    const i = heap.pop();
    if (done[i]) continue;
    done[i] = 1;
    const a = scene.cells[i];
    for (const j of scene.mesh.cellNeighbors[i]) {
      if (done[j] || !allowed(j)) continue;
      const b = scene.cells[j];
      const next = cost[i] + dist(a.center, b.center) * (1 + 7 * Math.abs(a.elevation - b.elevation));
      if (next >= cost[j]) continue;
      cost[j] = next;
      owner.set(j, owner.get(i)!);
      heap.push(j, next);
    }
  }
  return owner;
}

export function placeCivilizations(doc: MapDocumentV1, scene: RenderScene, sites: LocatedSite[]) {
  const { mesh, cells } = scene;
  const land = (id: number) => cells[id].isLand && !cells[id].isLake;
  const idOf = (s: LocatedSite) => mesh.findCell(...s.position);
  const realms = new Map<string, RealmEntity>();
  const seeds = new Map<number, string>();
  const provinces = sites.filter(s => s.kind === 'province');
  const addRealm = (name: string, site: LocatedSite) => {
    if (realms.has(name)) return;
    const i = realms.size;
    const entity: RealmEntity = {
      id: 'state_' + i, name, type: stateType(name), source: 'manual', capitalId: null,
      labelAnchor: site.position, color: REALM_COLOR_PALETTE[i % REALM_COLOR_PALETTE.length],
      summary: site.kind === 'polity' ? site.summary : undefined,
    };
    realms.set(name, entity);
    doc.layers.realms.push(entity);
  };
  for (const s of sites) if (s.kind === 'polity') addRealm(s.name, s);
  for (const s of sites) if (s.realm) addRealm(s.realm, s);
  const stateFor = (s: LocatedSite) => realms.get(s.kind === 'polity' ? s.name :
    s.realm ?? provinces.find(p => p.name === s.parentName)?.realm ?? s.parentName ?? '');

  for (const s of sites) {
    if (s.kind === 'sea' || s.kind === 'lake' || s.kind === 'river' || s.kind === 'continent') continue;
    const id = idOf(s);
    const state = stateFor(s);
    if (land(id) && (state || s.parentName || s.kind === 'tundra') && (!seeds.has(id) || state)) {
      seeds.set(id, state?.id ?? '');
    }
  }

  for (const s of sites) {
    if (!isSettlement(s.kind)) continue;
    const realm = stateFor(s);
    const id = 'site_' + doc.layers.settlements.length;
    const cell = idOf(s);
    if (!land(cell)) throw new Error('陆地与地点冲突 · ' + s.name);
    if (realm) seeds.set(cell, realm.id);
    if (realm && s.kind === 'capital' && !realm.capitalId) realm.capitalId = id;
    doc.layers.settlements.push({
      id, name: s.name, kind: s.kind, position: s.position,
      source: 'manual', realmId: realm?.id ?? null, status: s.kind === 'ruin' ? 'ruined' : 'thriving',
      importance: s.kind === 'capital' ? 5 : s.kind === 'city' || (s.kind === 'port' && (s.waterfront === 'sea' || s.waterfront === 'estuary')) ? 4 : s.kind === 'village' ? 2 : 3,
      summary: [s.parentName, s.summary].filter(Boolean).join(' · ').slice(0, 950),
    });
  }

  // Labels over bays or at sea are common. Move only the territory seed, never the city.
  for (const state of realms.values()) {
    if ([...seeds.values()].includes(state.id)) continue;
    let best = -1, distance = Infinity;
    for (const c of cells) {
      if (!land(c.cellId) || seeds.has(c.cellId)) continue;
      const d = dist(c.center, state.labelAnchor);
      if (d < distance) { best = c.cellId; distance = d; }
    }
    if (best < 0) throw new Error('缺少可分配的陆地 · ' + state.name);
    seeds.set(best, state.id);
  }
  const owned = spread(scene, seeds, land);
  for (const [id, realm] of owned) if (realm) doc.overrides.realmCells[id] = realm;
  for (const s of doc.layers.settlements) {
    const cell = mesh.findCell(...s.position);
    if (s.realmId && owned.get(cell) !== s.realmId) throw new Error('不同国家的聚落挤在同一格，请提高精度 · ' + s.name);
  }

  const provinceSeeds = new Map<number, string>();
  const byId = new Map<string, LocatedSite>();
  for (const p of provinces) {
    const realm = stateFor(p);
    if (!realm) continue;
    const id = 'province_' + byId.size;
    byId.set(id, p);
    for (const s of sites) {
      if ((s === p || s.parentName === p.name) && owned.get(idOf(s)) === realm.id) provinceSeeds.set(idOf(s), id);
    }
  }
  for (const realm of realms.values()) {
    const starts = new Map([...provinceSeeds].filter(([id]) => owned.get(id) === realm.id));
    if (!starts.size) continue;
    const parts = spread(scene, starts, id => owned.get(id) === realm.id);
    for (const id of new Set(starts.values())) {
      const p = byId.get(id)!;
      const ids = [...parts].filter(([, key]) => id === key).map(([i]) => i);
      const rings = extractBoundaryRings(ids, mesh.cellPolygons);
      const polygons = assembleMultiPolygon(rings.outerRings, rings.holeRings);
      if (!polygons.length) continue;
      (doc.layers.provinces ??= []).push({
        id, realmId: realm.id, name: p.name, polygons, labelAnchor: p.position, source: 'manual',
      });
    }
  }
}
