/**
 * World Map Studio — Architectural Interior Floorplan Generator
 * (src/generators/interiorPlanGenerator.ts)
 *
 * Pure TypeScript, zero React / DOM dependencies, zero upward circular imports.
 * Generates genuine architectural floorplans (`MapDocumentV1` with
 * `scaleKind: 'interior'` and `doc.extensions['wms.streetLayout'].interiorPlan`)
 * when drilling into buildings or city landmarks — eliminating the legacy
 * outdoor Voronoi island fallback (`'child-skeleton'`).
 */

import {
  createDefaultBuildingZLayers,
  type MapScaleKind,
} from '../schema/atlas';
import type {
  CityLandmarkCategory,
  InteriorFloorMaterial,
  InteriorFloorplanSpec,
  InteriorFurnitureKind,
  InteriorFurnitureSpec,
  InteriorOpeningSpec,
  InteriorRoomKind,
  InteriorRoomSpec,
  InteriorStairSpec,
  InteriorWallSpec,
  StreetLayoutScene,
} from '../schema/engine-contract';
import {
  DEFAULT_COORDINATE_HEIGHT,
  DEFAULT_COORDINATE_WIDTH,
  createEmptyOverrides,
  type MapDocumentV1,
  type ThemeId,
  type Vec2,
} from '../schema/types';
import {
  STREET_LAYOUT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
} from '../engine/extensionKeys';
import { generateDocument } from '../engine/generator';
import { createPrng, type Prng } from '../engine/prng';
import type { MapGeneratorContext, MapGeneratorPlugin } from '../engine/registry';
import { deepClone } from '../engine/utils';

export const INTERIOR_FLOORPLAN_GENERATOR_ID = 'interior-floorplan' as const;

export type InteriorArchetype =
  | 'palace'
  | 'cathedral'
  | 'tavern'
  | 'academy'
  | 'fortress'
  | 'market'
  | 'smith'
  | 'hospital'
  | 'house';

interface FloorplanBuildContext {
  buildingName: string;
  categoryLabel: string;
  archetype: InteriorArchetype;
  /** Building envelope top-left & dimensions in logical scene units (1600×1000 canvas). */
  ox: number;
  oy: number;
  bw: number;
  bh: number;
  widthMeters: number;
  heightMeters: number;
  extWallThick: number;
  intWallThick: number;
  rng: Prng;
  rooms: InteriorRoomSpec[];
  walls: InteriorWallSpec[];
  openings: InteriorOpeningSpec[];
  stairs: InteriorStairSpec[];
  pillars: Array<{ position: Vec2; radius: number }>;
  furniture: InteriorFurnitureSpec[];
  seq: { r: number; w: number; o: number; s: number; f: number };
}

/* -------------------------------------------------------------------------- */
/* Geometry & Builder Helpers                                                 */
/* -------------------------------------------------------------------------- */

function r1(n: number): number {
  return Math.round(n * 10) / 10;
}

function rectPoly(x: number, y: number, w: number, h: number): Vec2[] {
  return [
    [r1(x), r1(y)],
    [r1(x + w), r1(y)],
    [r1(x + w), r1(y + h)],
    [r1(x), r1(y + h)],
  ];
}

function regularPolygon(cx: number, cy: number, rx: number, ry: number, sides: number): Vec2[] {
  const pts: Vec2[] = [];
  for (let i = 0; i < sides; i += 1) {
    const a = (i / sides) * Math.PI * 2 - Math.PI / sides;
    pts.push([r1(cx + Math.cos(a) * rx), r1(cy + Math.sin(a) * ry)]);
  }
  return pts;
}

function polygonAreaUnits(poly: readonly Vec2[]): number {
  let sum = 0;
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(sum) * 0.5;
}

function createBuildCtx(
  buildingName: string,
  categoryLabel: string,
  archetype: InteriorArchetype,
  widthMeters: number,
  heightMeters: number,
  canvasW: number,
  canvasH: number,
  rng: Prng,
): FloorplanBuildContext {
  const padX = canvasW * 0.1;
  const padY = canvasH * 0.12;
  const maxW = canvasW - padX * 2;
  const maxH = canvasH - padY * 2;
  const aspect = widthMeters / Math.max(1, heightMeters);
  let bw = maxW;
  let bh = bw / aspect;
  if (bh > maxH) {
    bh = maxH;
    bw = bh * aspect;
  }
  const ox = (canvasW - bw) * 0.5;
  const oy = (canvasH - bh) * 0.5;
  const unitsPerMeter = bw / Math.max(1, widthMeters);
  const extWallThick = r1(Math.max(8, Math.min(18, unitsPerMeter * 0.55)));
  const intWallThick = r1(Math.max(5, Math.min(11, unitsPerMeter * 0.32)));

  return {
    buildingName,
    categoryLabel,
    archetype,
    ox,
    oy,
    bw,
    bh,
    widthMeters,
    heightMeters,
    extWallThick,
    intWallThick,
    rng,
    rooms: [],
    walls: [],
    openings: [],
    stairs: [],
    pillars: [],
    furniture: [],
    seq: { r: 0, w: 0, o: 0, s: 0, f: 0 },
  };
}

/** Normalized [0..1] to logical scene coordinate inside building envelope. */
function px(c: FloorplanBuildContext, u: number): number {
  return r1(c.ox + c.bw * u);
}
function py(c: FloorplanBuildContext, v: number): number {
  return r1(c.oy + c.bh * v);
}
function pw(c: FloorplanBuildContext, du: number): number {
  return r1(c.bw * du);
}
function ph(c: FloorplanBuildContext, dv: number): number {
  return r1(c.bh * dv);
}

function addRoom(
  c: FloorplanBuildContext,
  name: string,
  kind: InteriorRoomKind,
  polygon: Vec2[],
  floorMaterial: InteriorFloorMaterial,
  labelPos?: Vec2,
  summary?: string,
): InteriorRoomSpec {
  c.seq.r += 1;
  const unitScale = (c.widthMeters / c.bw) * (c.heightMeters / c.bh);
  const areaSqm = Math.max(4, Math.round(polygonAreaUnits(polygon) * unitScale));
  let cx = 0;
  let cy = 0;
  for (const p of polygon) {
    cx += p[0];
    cy += p[1];
  }
  const n = Math.max(1, polygon.length);
  const room: InteriorRoomSpec = {
    id: `room_${c.seq.r}`,
    name,
    kind,
    polygon,
    floorMaterial,
    labelPosition: labelPos ?? [r1(cx / n), r1(cy / n)],
    areaSqm,
    ...(summary ? { summary } : {}),
  };
  c.rooms.push(room);
  return room;
}

function addRectRoom(
  c: FloorplanBuildContext,
  name: string,
  kind: InteriorRoomKind,
  u: number,
  v: number,
  du: number,
  dv: number,
  floorMaterial: InteriorFloorMaterial,
  summary?: string,
): InteriorRoomSpec {
  return addRoom(c, name, kind, rectPoly(px(c, u), py(c, v), pw(c, du), ph(c, dv)), floorMaterial, undefined, summary);
}

function addWall(
  c: FloorplanBuildContext,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  isExterior: boolean,
): InteriorWallSpec {
  c.seq.w += 1;
  const wall: InteriorWallSpec = {
    id: `wall_${c.seq.w}`,
    from: [px(c, u0), py(c, v0)],
    to: [px(c, u1), py(c, v1)],
    thickness: isExterior ? c.extWallThick : c.intWallThick,
    isExterior,
  };
  c.walls.push(wall);
  return wall;
}

function addOpening(
  c: FloorplanBuildContext,
  kind: InteriorOpeningSpec['kind'],
  u: number,
  v: number,
  orientation: 'h' | 'v',
  widthMetersOrRatio: number,
  isExterior: boolean,
  opts?: { swingSign?: 1 | -1; fromRoomId?: string; toRoomId?: string },
): InteriorOpeningSpec {
  c.seq.o += 1;
  const refLen = orientation === 'h' ? c.bw : c.bh;
  const widthUnits = r1(
    Math.max(
      24,
      Math.min(
        refLen * 0.25,
        widthMetersOrRatio <= 0.45 ? refLen * widthMetersOrRatio : (widthMetersOrRatio / c.widthMeters) * c.bw,
      ),
    ),
  );
  const opening: InteriorOpeningSpec = {
    id: `open_${c.seq.o}`,
    kind,
    position: [px(c, u), py(c, v)],
    angle: orientation === 'h' ? 0 : Math.PI * 0.5,
    width: widthUnits,
    wallThickness: isExterior ? c.extWallThick : c.intWallThick,
    swingSign: opts?.swingSign ?? 1,
    ...(opts?.fromRoomId ? { fromRoomId: opts.fromRoomId } : {}),
    ...(opts?.toRoomId ? { toRoomId: opts.toRoomId } : {}),
  };
  c.openings.push(opening);
  return opening;
}

function addWindowRow(
  c: FloorplanBuildContext,
  orientation: 'h' | 'v',
  fixedCoord: number,
  start: number,
  end: number,
  count: number,
): void {
  for (let i = 0; i < count; i += 1) {
    const t = start + ((end - start) * (i + 0.5)) / count;
    if (orientation === 'h') {
      addOpening(c, 'window', t, fixedCoord, 'h', 0.045, true);
    } else {
      addOpening(c, 'window', fixedCoord, t, 'v', 0.055, true);
    }
  }
}

function addStair(
  c: FloorplanBuildContext,
  u: number,
  v: number,
  du: number,
  dv: number,
  directionAngle: number,
  steps: number,
  leadsTo: 'up' | 'down',
  label?: string,
): void {
  c.seq.s += 1;
  c.stairs.push({
    id: `stair_${c.seq.s}`,
    polygon: rectPoly(px(c, u), py(c, v), pw(c, du), ph(c, dv)),
    directionAngle,
    steps,
    leadsTo,
    ...(label ? { label } : {}),
  });
}

function addFurniture(
  c: FloorplanBuildContext,
  kind: InteriorFurnitureKind,
  u: number,
  v: number,
  du: number,
  dv: number,
  angle = 0,
  roomId?: string,
  label?: string,
): void {
  c.seq.f += 1;
  c.furniture.push({
    id: `furn_${c.seq.f}`,
    kind,
    position: [px(c, u), py(c, v)],
    width: r1(Math.max(10, pw(c, du))),
    height: r1(Math.max(8, ph(c, dv))),
    angle,
    ...(roomId ? { roomId } : {}),
    ...(label ? { label } : {}),
  });
}

function addPillar(c: FloorplanBuildContext, u: number, v: number, radius = 9): void {
  c.pillars.push({ position: [px(c, u), py(c, v)], radius });
}

/* -------------------------------------------------------------------------- */
/* Category Resolution                                                        */
/* -------------------------------------------------------------------------- */

const LANDMARK_CATEGORY_TO_ARCHETYPE: Record<CityLandmarkCategory, InteriorArchetype> = {
  palace: 'palace',
  cathedral: 'cathedral',
  tavern: 'tavern',
  inn: 'tavern',
  academy: 'academy',
  library: 'academy',
  alchemy_guild: 'academy',
  guardhouse: 'fortress',
  market: 'market',
  adventurer_guild: 'market',
  harbor: 'market',
  station: 'market',
  black_market: 'market',
  smith: 'smith',
  hospital: 'hospital',
  custom: 'house',
};

export function resolveInteriorArchetype(
  title?: string,
  landmarkCategory?: CityLandmarkCategory,
): { archetype: InteriorArchetype; categoryLabel: string } {
  if (landmarkCategory && LANDMARK_CATEGORY_TO_ARCHETYPE[landmarkCategory]) {
    const mapped = LANDMARK_CATEGORY_TO_ARCHETYPE[landmarkCategory];
    return { archetype: mapped, categoryLabel: landmarkCategory };
  }
  const t = (title ?? '').toLowerCase();
  if (/王宫|皇宫|宫殿|城堡|堡垒|宫廷|大殿|palace|castle|citadel|keep/.test(t)) {
    return { archetype: 'palace', categoryLabel: 'palace' };
  }
  if (/教堂|圣堂|神殿|修道院|大圣堂|祭坛|cathedral|temple|chapel|abbey|church|shrine/.test(t)) {
    return { archetype: 'cathedral', categoryLabel: 'cathedral' };
  }
  if (/酒馆|旅店|客栈|酒吧|驿站|饭庄|tavern|inn|pub|alehouse/.test(t)) {
    return { archetype: 'tavern', categoryLabel: 'tavern' };
  }
  if (/学院|图书馆|藏书|书院|魔法塔|研究院|炼金|academy|library|archive|university|guild.*alch/.test(t)) {
    return { archetype: 'academy', categoryLabel: 'academy' };
  }
  if (/兵营|卫戍|军营|哨所|要塞|城门楼|武器库|barracks|fort|guard|armory|garrison/.test(t)) {
    return { archetype: 'fortress', categoryLabel: 'guardhouse' };
  }
  if (/公会|商会|集市|黑市|市场|码头|仓库|车站|大厅|guild|market|bazaar|warehouse|harbor|station/.test(t)) {
    return { archetype: 'market', categoryLabel: 'market' };
  }
  if (/铁匠|锻造|铸造|工坊|冶炼|smith|forge|foundry|workshop/.test(t)) {
    return { archetype: 'smith', categoryLabel: 'smith' };
  }
  if (/医馆|医院|药房|疗养|诊所|hospital|clinic|infirmary|apothecary/.test(t)) {
    return { archetype: 'hospital', categoryLabel: 'hospital' };
  }
  return { archetype: 'house', categoryLabel: 'house' };
}

/* -------------------------------------------------------------------------- */
/* Archetype Floorplan Builders                                               */
/* -------------------------------------------------------------------------- */

function buildPalacePlan(c: FloorplanBuildContext): void {
  // Exterior walls
  addWall(c, 0, 0, 1, 0, true);
  addWall(c, 1, 0, 1, 1, true);
  addWall(c, 1, 1, 0, 1, true);
  addWall(c, 0, 1, 0, 0, true);

  // North Royal Garden
  const garden = addRectRoom(c, '御花园', 'garden', 0.28, 0.0, 0.44, 0.22, 'garden');
  // Central Throne Room
  const throne = addRectRoom(c, '王座大殿', 'throne_room', 0.28, 0.22, 0.44, 0.46, 'marble');
  // West Council Chamber & Stair
  const council = addRectRoom(c, '议政厅', 'council', 0.0, 0.22, 0.22, 0.46, 'marble');
  const nwRoom = addRectRoom(c, '御书房', 'office', 0.0, 0.0, 0.28, 0.22, 'wood');
  const swStair = addRectRoom(c, '西翼阶梯', 'stairwell', 0.0, 0.68, 0.22, 0.32, 'stone');
  // East Banquet Hall & Stair
  const dining = addRectRoom(c, '宴会厅', 'dining', 0.78, 0.22, 0.22, 0.46, 'marble');
  const neRoom = addRectRoom(c, '内侍厅', 'chamber', 0.72, 0.0, 0.28, 0.22, 'carpet');
  const seStair = addRectRoom(c, '东翼阶梯', 'stairwell', 0.78, 0.68, 0.22, 0.32, 'stone');
  // Corridors & Forecourt
  const westCorr = addRectRoom(c, '西迴廊', 'corridor', 0.22, 0.22, 0.06, 0.46, 'stone');
  const eastCorr = addRectRoom(c, '东迴廊', 'corridor', 0.72, 0.22, 0.06, 0.46, 'stone');
  const court = addRectRoom(c, '南前庭门廊', 'courtyard', 0.22, 0.68, 0.56, 0.32, 'stone');

  // Interior walls
  addWall(c, 0, 0.22, 1, 0.22, false);
  addWall(c, 0, 0.68, 1, 0.68, false);
  addWall(c, 0.28, 0, 0.28, 0.68, false);
  addWall(c, 0.72, 0, 0.72, 0.68, false);
  addWall(c, 0.22, 0.22, 0.22, 1, false);
  addWall(c, 0.78, 0.22, 0.78, 1, false);

  // Openings (main axis double doors, side arches, windows)
  addOpening(c, 'double_door', 0.5, 1.0, 'h', 3.4, true, { toRoomId: court.id });
  addOpening(c, 'double_door', 0.5, 0.68, 'h', 3.2, false, { fromRoomId: court.id, toRoomId: throne.id });
  addOpening(c, 'arch', 0.5, 0.22, 'h', 3.0, false, { fromRoomId: throne.id, toRoomId: garden.id });
  addOpening(c, 'door', 0.28, 0.45, 'v', 1.8, false, { fromRoomId: westCorr.id, toRoomId: throne.id });
  addOpening(c, 'door', 0.22, 0.45, 'v', 1.6, false, { fromRoomId: council.id, toRoomId: westCorr.id, swingSign: -1 });
  addOpening(c, 'door', 0.72, 0.45, 'v', 1.8, false, { fromRoomId: throne.id, toRoomId: eastCorr.id });
  addOpening(c, 'door', 0.78, 0.45, 'v', 1.6, false, { fromRoomId: eastCorr.id, toRoomId: dining.id });
  addOpening(c, 'door', 0.14, 0.22, 'h', 1.5, false, { fromRoomId: council.id, toRoomId: nwRoom.id });
  addOpening(c, 'door', 0.86, 0.22, 'h', 1.5, false, { fromRoomId: dining.id, toRoomId: neRoom.id });
  addOpening(c, 'arch', 0.22, 0.84, 'v', 2.0, false, { fromRoomId: swStair.id, toRoomId: court.id });
  addOpening(c, 'arch', 0.78, 0.84, 'v', 2.0, false, { fromRoomId: court.id, toRoomId: seStair.id });
  addWindowRow(c, 'h', 0.0, 0.04, 0.24, 2);
  addWindowRow(c, 'h', 0.0, 0.76, 0.96, 2);
  addWindowRow(c, 'v', 0.0, 0.26, 0.64, 3);
  addWindowRow(c, 'v', 1.0, 0.26, 0.64, 3);
  addWindowRow(c, 'h', 1.0, 0.26, 0.42, 1);
  addWindowRow(c, 'h', 1.0, 0.58, 0.74, 1);

  // Pillars lining the Throne Hall
  for (let i = 0; i < 4; i += 1) {
    const v = 0.30 + i * 0.105;
    addPillar(c, 0.36, v, 10);
    addPillar(c, 0.64, v, 10);
  }

  // Stairs
  addStair(c, 0.04, 0.74, 0.14, 0.20, -Math.PI * 0.5, 10, 'up', '西塔上行');
  addStair(c, 0.82, 0.74, 0.14, 0.20, -Math.PI * 0.5, 10, 'up', '东塔上行');

  // Furniture
  addFurniture(c, 'carpet_runner', 0.5, 0.48, 0.10, 0.38, 0, throne.id);
  addFurniture(c, 'throne', 0.5, 0.28, 0.07, 0.06, 0, throne.id, '王座');
  addFurniture(c, 'long_table', 0.11, 0.45, 0.07, 0.26, 0, council.id);
  addFurniture(c, 'desk', 0.14, 0.10, 0.09, 0.06, 0, nwRoom.id);
  addFurniture(c, 'bookshelf', 0.04, 0.11, 0.03, 0.14, 0, nwRoom.id);
  addFurniture(c, 'long_table', 0.89, 0.45, 0.07, 0.28, 0, dining.id);
  addFurniture(c, 'fireplace', 0.96, 0.45, 0.03, 0.10, 0, dining.id);
  addFurniture(c, 'bed', 0.88, 0.09, 0.09, 0.08, 0, neRoom.id);
  addFurniture(c, 'fountain', 0.5, 0.11, 0.09, 0.11, 0, garden.id, '喷泉');
  addFurniture(c, 'statue', 0.36, 0.11, 0.035, 0.045, 0, garden.id);
  addFurniture(c, 'statue', 0.64, 0.11, 0.035, 0.045, 0, garden.id);
  addFurniture(c, 'statue', 0.36, 0.84, 0.035, 0.045, 0, court.id);
  addFurniture(c, 'statue', 0.64, 0.84, 0.035, 0.045, 0, court.id);
}

function buildCathedralPlan(c: FloorplanBuildContext): void {
  // Outer Latin-cross envelope (for poche shadow)
  const narthex = addRectRoom(c, '前廊门厅', 'main_hall', 0.0, 0.30, 0.12, 0.40, 'stone');
  const nave = addRectRoom(c, '中央中殿', 'nave', 0.12, 0.30, 0.44, 0.40, 'marble');
  const nAisle = addRectRoom(c, '北侧廊', 'corridor', 0.12, 0.16, 0.44, 0.14, 'stone');
  const sAisle = addRectRoom(c, '南侧廊', 'corridor', 0.12, 0.70, 0.44, 0.14, 'stone');
  const nTran = addRectRoom(c, '北耳堂', 'transept', 0.56, 0.0, 0.22, 0.30, 'marble');
  const crossing = addRectRoom(c, '交叉大厅', 'main_hall', 0.56, 0.30, 0.22, 0.40, 'marble');
  const sTran = addRectRoom(c, '南耳堂', 'transept', 0.56, 0.70, 0.22, 0.30, 'marble');
  const sanctuary = addRectRoom(c, '圣坛区', 'sanctuary', 0.78, 0.28, 0.22, 0.44, 'carpet');
  const cloister = addRectRoom(c, '修道院迴廊', 'cloister', 0.12, 0.84, 0.44, 0.16, 'garden');

  // Exterior walls matching Latin cross
  addWall(c, 0, 0.30, 0, 0.70, true);
  addWall(c, 0, 0.30, 0.12, 0.30, true);
  addWall(c, 0, 0.70, 0.12, 0.70, true);
  addWall(c, 0.12, 0.16, 0.56, 0.16, true);
  addWall(c, 0.12, 0.16, 0.12, 0.30, true);
  addWall(c, 0.12, 0.70, 0.12, 1.0, true);
  addWall(c, 0.12, 1.0, 0.78, 1.0, true);
  addWall(c, 0.56, 0.0, 0.56, 0.16, true);
  addWall(c, 0.56, 0.0, 0.78, 0.0, true);
  addWall(c, 0.78, 0.0, 0.78, 0.28, true);
  addWall(c, 0.78, 0.28, 1.0, 0.28, true);
  addWall(c, 1.0, 0.28, 1.0, 0.72, true);
  addWall(c, 0.78, 0.72, 1.0, 0.72, true);
  addWall(c, 0.78, 0.72, 0.78, 1.0, true);

  // Interior walls
  addWall(c, 0.12, 0.30, 0.12, 0.70, false);
  addWall(c, 0.12, 0.84, 0.56, 0.84, false);
  addWall(c, 0.56, 0.70, 0.56, 1.0, false);
  addWall(c, 0.78, 0.28, 0.78, 0.72, false);

  // Openings
  addOpening(c, 'double_door', 0.0, 0.50, 'v', 3.4, true, { toRoomId: narthex.id });
  addOpening(c, 'double_door', 0.12, 0.50, 'v', 3.0, false, { fromRoomId: narthex.id, toRoomId: nave.id });
  addOpening(c, 'arch', 0.78, 0.50, 'v', 3.6, false, { fromRoomId: crossing.id, toRoomId: sanctuary.id });
  addOpening(c, 'arch', 0.34, 0.84, 'h', 2.4, false, { fromRoomId: sAisle.id, toRoomId: cloister.id });
  addOpening(c, 'door', 0.56, 0.85, 'v', 1.8, false, { fromRoomId: cloister.id, toRoomId: sTran.id });
  addWindowRow(c, 'h', 0.16, 0.16, 0.52, 4);
  addWindowRow(c, 'h', 0.0, 0.59, 0.75, 2);
  addWindowRow(c, 'h', 1.0, 0.59, 0.75, 2);
  addWindowRow(c, 'v', 1.0, 0.33, 0.67, 3);

  // Nave colonnade pillars
  for (let i = 0; i < 4; i += 1) {
    const u = 0.20 + i * 0.10;
    addPillar(c, u, 0.30, 11);
    addPillar(c, u, 0.70, 11);
  }
  addPillar(c, 0.56, 0.30, 13);
  addPillar(c, 0.78, 0.30, 13);
  addPillar(c, 0.56, 0.70, 13);
  addPillar(c, 0.78, 0.70, 13);

  // Bell-tower stairs
  addStair(c, 0.02, 0.33, 0.08, 0.12, -Math.PI * 0.5, 8, 'up', '北钟楼');
  addStair(c, 0.02, 0.55, 0.08, 0.12, Math.PI * 0.5, 8, 'up', '南钟楼');

  // Furniture
  addFurniture(c, 'carpet_runner', 0.44, 0.50, 0.58, 0.09, 0, nave.id);
  addFurniture(c, 'desk', 0.72, 0.37, 0.045, 0.06, 0, crossing.id, '讲道台');
  addFurniture(c, 'fountain', 0.06, 0.50, 0.04, 0.06, 0, narthex.id, '圣水盆');
  for (let i = 0; i < 4; i += 1) {
    const u = 0.21 + i * 0.085;
    addFurniture(c, 'pew_row', u, 0.39, 0.045, 0.11, 0, nave.id);
    addFurniture(c, 'pew_row', u, 0.61, 0.045, 0.11, 0, nave.id);
  }
  addFurniture(c, 'altar', 0.89, 0.50, 0.08, 0.16, 0, sanctuary.id, '主祭坛');
  addFurniture(c, 'statue', 0.67, 0.10, 0.045, 0.06, 0, nTran.id);
  addFurniture(c, 'statue', 0.67, 0.90, 0.045, 0.06, 0, sTran.id);
  addFurniture(c, 'fountain', 0.34, 0.92, 0.065, 0.095, 0, cloister.id, '圣泉');
  addFurniture(c, 'statue', 0.24, 0.22, 0.03, 0.04, 0, nAisle.id);
}

function buildTavernPlan(c: FloorplanBuildContext): void {
  addWall(c, 0, 0, 1, 0, true);
  addWall(c, 1, 0, 1, 1, true);
  addWall(c, 1, 1, 0, 1, true);
  addWall(c, 0, 1, 0, 0, true);

  const guest1 = addRectRoom(c, '一号客房', 'guest_room', 0.0, 0.0, 0.26, 0.30, 'wood');
  const guest2 = addRectRoom(c, '二号客房', 'guest_room', 0.26, 0.0, 0.26, 0.30, 'wood');
  const guest3 = addRectRoom(c, '三号雅间', 'guest_room', 0.52, 0.0, 0.24, 0.30, 'carpet');
  const cellar = addRectRoom(c, '酒窖入口', 'cellar', 0.76, 0.0, 0.24, 0.30, 'dirt');
  const corr = addRectRoom(c, '客房过道', 'corridor', 0.0, 0.30, 0.76, 0.12, 'wood');
  const bar = addRectRoom(c, '吧台酒柜', 'bar', 0.56, 0.42, 0.44, 0.28, 'wood');
  const kitchen = addRectRoom(c, '后厨灶间', 'kitchen', 0.76, 0.70, 0.24, 0.30, 'tile');
  const dining = addRectRoom(c, '大堂酒厅', 'dining', 0.0, 0.42, 0.56, 0.58, 'wood');
  const foyer = addRectRoom(c, '玄关门厅', 'main_hall', 0.56, 0.70, 0.20, 0.30, 'stone');

  addWall(c, 0, 0.30, 1, 0.30, false);
  addWall(c, 0.26, 0, 0.26, 0.30, false);
  addWall(c, 0.52, 0, 0.52, 0.30, false);
  addWall(c, 0.76, 0, 0.76, 1.0, false);
  addWall(c, 0, 0.42, 0.76, 0.42, false);
  addWall(c, 0.56, 0.70, 1.0, 0.70, false);

  addOpening(c, 'double_door', 0.66, 1.0, 'h', 2.4, true, { toRoomId: foyer.id });
  addOpening(c, 'arch', 0.56, 0.85, 'v', 2.2, false, { fromRoomId: foyer.id, toRoomId: dining.id });
  addOpening(c, 'door', 0.76, 0.56, 'v', 1.4, false, { fromRoomId: bar.id, toRoomId: kitchen.id });
  addOpening(c, 'door', 0.88, 0.70, 'h', 1.4, false, { fromRoomId: kitchen.id, toRoomId: bar.id });
  addOpening(c, 'door', 0.76, 0.16, 'v', 1.4, false, { fromRoomId: guest3.id, toRoomId: cellar.id });
  addOpening(c, 'arch', 0.28, 0.42, 'h', 2.2, false, { fromRoomId: dining.id, toRoomId: corr.id });
  addOpening(c, 'door', 0.13, 0.30, 'h', 1.3, false, { fromRoomId: corr.id, toRoomId: guest1.id });
  addOpening(c, 'door', 0.39, 0.30, 'h', 1.3, false, { fromRoomId: corr.id, toRoomId: guest2.id });
  addOpening(c, 'door', 0.64, 0.30, 'h', 1.3, false, { fromRoomId: corr.id, toRoomId: guest3.id });
  addWindowRow(c, 'h', 0.0, 0.05, 0.72, 3);
  addWindowRow(c, 'h', 1.0, 0.06, 0.50, 3);
  addWindowRow(c, 'v', 0.0, 0.48, 0.92, 2);

  addStair(c, 0.80, 0.06, 0.16, 0.18, 0, 8, 'down', '下往酒窖');
  addStair(c, 0.60, 0.32, 0.13, 0.08, 0, 6, 'up', '二楼');

  // Furniture
  addFurniture(c, 'bar_counter', 0.62, 0.56, 0.08, 0.22, 0, bar.id, '吧台');
  addFurniture(c, 'barrel', 0.86, 0.48, 0.06, 0.07, 0, bar.id);
  addFurniture(c, 'barrel', 0.93, 0.48, 0.06, 0.07, 0, bar.id);
  addFurniture(c, 'barrel', 0.86, 0.22, 0.07, 0.08, 0, cellar.id);
  addFurniture(c, 'crate', 0.94, 0.22, 0.06, 0.07, 0, cellar.id);
  addFurniture(c, 'fireplace', 0.04, 0.70, 0.05, 0.16, 0, dining.id, '壁炉');
  addFurniture(c, 'round_table', 0.22, 0.58, 0.11, 0.14, 0, dining.id);
  addFurniture(c, 'round_table', 0.42, 0.58, 0.11, 0.14, 0, dining.id);
  addFurniture(c, 'long_table', 0.24, 0.84, 0.20, 0.09, 0, dining.id);
  addFurniture(c, 'round_table', 0.46, 0.84, 0.10, 0.13, 0, dining.id);
  addFurniture(c, 'cauldron', 0.92, 0.82, 0.07, 0.09, 0, kitchen.id);
  addFurniture(c, 'desk', 0.84, 0.92, 0.10, 0.07, 0, kitchen.id);
  addFurniture(c, 'bed', 0.09, 0.12, 0.11, 0.13, 0, guest1.id);
  addFurniture(c, 'desk', 0.20, 0.09, 0.07, 0.08, 0, guest1.id);
  addFurniture(c, 'bed', 0.35, 0.12, 0.11, 0.13, 0, guest2.id);
  addFurniture(c, 'desk', 0.46, 0.09, 0.07, 0.08, 0, guest2.id);
  addFurniture(c, 'bed', 0.62, 0.12, 0.12, 0.13, 0, guest3.id);
  addFurniture(c, 'desk', 0.71, 0.10, 0.06, 0.08, 0, guest3.id);
  addFurniture(c, 'crate', 0.70, 0.92, 0.07, 0.06, 0, foyer.id);
}

function buildAcademyPlan(c: FloorplanBuildContext): void {
  addWall(c, 0, 0, 1, 0, true);
  addWall(c, 1, 0, 1, 1, true);
  addWall(c, 1, 1, 0, 1, true);
  addWall(c, 0, 1, 0, 0, true);

  const lecture = addRectRoom(c, '阶梯讲堂', 'lecture', 0.28, 0.0, 0.44, 0.26, 'stone');
  const westArchive = addRectRoom(c, '西藏书阁', 'archive', 0.0, 0.0, 0.28, 0.72, 'wood');
  const eastLab = addRectRoom(c, '炼金工坊', 'workshop', 0.72, 0.0, 0.28, 0.72, 'tile');
  const foyer = addRectRoom(c, '入口大厅', 'main_hall', 0.28, 0.74, 0.44, 0.26, 'marble');
  const swStair = addRectRoom(c, '西侧楼梯', 'stairwell', 0.0, 0.72, 0.28, 0.28, 'stone');
  const seStair = addRectRoom(c, '东侧办公室', 'office', 0.72, 0.72, 0.28, 0.28, 'wood');

  // Circular Reading Rotunda inside central bay
  const rotunda = addRoom(
    c,
    '圆形阅览大厅',
    'reading_rotunda',
    regularPolygon(px(c, 0.50), py(c, 0.50), pw(c, 0.20), ph(c, 0.23), 12),
    'marble',
  );

  addWall(c, 0.28, 0, 0.28, 1.0, false);
  addWall(c, 0.72, 0, 0.72, 1.0, false);
  addWall(c, 0.28, 0.26, 0.72, 0.26, false);
  addWall(c, 0.28, 0.74, 0.72, 0.74, false);
  addWall(c, 0, 0.72, 0.28, 0.72, false);
  addWall(c, 0.72, 0.72, 1.0, 0.72, false);

  addOpening(c, 'double_door', 0.50, 1.0, 'h', 3.0, true, { toRoomId: foyer.id });
  addOpening(c, 'arch', 0.50, 0.74, 'h', 2.8, false, { fromRoomId: foyer.id, toRoomId: rotunda.id });
  addOpening(c, 'arch', 0.50, 0.26, 'h', 2.4, false, { fromRoomId: rotunda.id, toRoomId: lecture.id });
  addOpening(c, 'door', 0.28, 0.50, 'v', 1.8, false, { fromRoomId: westArchive.id, toRoomId: rotunda.id });
  addOpening(c, 'door', 0.72, 0.50, 'v', 1.8, false, { fromRoomId: rotunda.id, toRoomId: eastLab.id });
  addOpening(c, 'door', 0.28, 0.86, 'v', 1.6, false, { fromRoomId: swStair.id, toRoomId: foyer.id });
  addOpening(c, 'door', 0.72, 0.86, 'v', 1.6, false, { fromRoomId: foyer.id, toRoomId: seStair.id });
  addWindowRow(c, 'h', 0.0, 0.05, 0.95, 5);
  addWindowRow(c, 'v', 0.0, 0.08, 0.65, 3);
  addWindowRow(c, 'v', 1.0, 0.08, 0.65, 3);

  addStair(c, 0.06, 0.77, 0.16, 0.18, -Math.PI * 0.5, 9, 'up', '塔楼上行');

  // Rotunda pillars & tables
  for (let i = 0; i < 6; i += 1) {
    const a = (i / 6) * Math.PI * 2;
    addPillar(c, 0.50 + Math.cos(a) * 0.15, 0.50 + Math.sin(a) * 0.17, 9);
  }
  addFurniture(c, 'round_table', 0.50, 0.50, 0.11, 0.13, 0, rotunda.id, '导读圆台');
  for (let i = 0; i < 4; i += 1) {
    addFurniture(c, 'bookshelf', 0.07 + i * 0.055, 0.36, 0.03, 0.50, 0, westArchive.id);
  }
  for (let i = 0; i < 3; i += 1) {
    addFurniture(c, 'pew_row', 0.50, 0.08 + i * 0.06, 0.28, 0.03, 0, lecture.id);
  }
  addFurniture(c, 'desk', 0.50, 0.23, 0.10, 0.04, 0, lecture.id);
  addFurniture(c, 'cauldron', 0.86, 0.20, 0.08, 0.10, 0, eastLab.id);
  addFurniture(c, 'cauldron', 0.86, 0.50, 0.08, 0.10, 0, eastLab.id);
  addFurniture(c, 'desk', 0.86, 0.35, 0.14, 0.07, 0, eastLab.id);
  addFurniture(c, 'desk', 0.86, 0.86, 0.12, 0.08, 0, seStair.id);
  addFurniture(c, 'statue', 0.38, 0.87, 0.04, 0.05, 0, foyer.id);
  addFurniture(c, 'statue', 0.62, 0.87, 0.04, 0.05, 0, foyer.id);
}

function buildFortressPlan(c: FloorplanBuildContext): void {
  addWall(c, 0, 0, 1, 0, true);
  addWall(c, 1, 0, 1, 1, true);
  addWall(c, 1, 1, 0, 1, true);
  addWall(c, 0, 1, 0, 0, true);

  const cmd = addRectRoom(c, '指挥官室', 'office', 0.24, 0.0, 0.52, 0.26, 'carpet');
  const armory = addRectRoom(c, '军械库', 'armory', 0.0, 0.0, 0.24, 0.72, 'stone');
  const barracks = addRectRoom(c, '卫队营房', 'barracks', 0.76, 0.0, 0.24, 0.72, 'wood');
  const yard = addRectRoom(c, '中央校场', 'training_yard', 0.24, 0.26, 0.52, 0.46, 'dirt');
  const gate = addRectRoom(c, '南门楼', 'gatehouse', 0.24, 0.72, 0.52, 0.28, 'stone');
  const swTower = addRectRoom(c, '西南塔楼', 'stairwell', 0.0, 0.72, 0.24, 0.28, 'stone');
  const seStorage = addRectRoom(c, '粮草库', 'storage', 0.76, 0.72, 0.24, 0.28, 'dirt');

  addWall(c, 0.24, 0, 0.24, 1.0, false);
  addWall(c, 0.76, 0, 0.76, 1.0, false);
  addWall(c, 0.24, 0.26, 0.76, 0.26, false);
  addWall(c, 0.0, 0.72, 1.0, 0.72, false);

  addOpening(c, 'double_door', 0.50, 1.0, 'h', 3.4, true, { toRoomId: gate.id });
  addOpening(c, 'arch', 0.50, 0.72, 'h', 3.2, false, { fromRoomId: gate.id, toRoomId: yard.id });
  addOpening(c, 'door', 0.50, 0.26, 'h', 1.8, false, { fromRoomId: yard.id, toRoomId: cmd.id });
  addOpening(c, 'door', 0.24, 0.49, 'v', 1.8, false, { fromRoomId: armory.id, toRoomId: yard.id });
  addOpening(c, 'door', 0.76, 0.49, 'v', 1.8, false, { fromRoomId: yard.id, toRoomId: barracks.id });
  addOpening(c, 'door', 0.24, 0.86, 'v', 1.5, false, { fromRoomId: swTower.id, toRoomId: gate.id });
  addOpening(c, 'door', 0.76, 0.86, 'v', 1.5, false, { fromRoomId: gate.id, toRoomId: seStorage.id });
  addWindowRow(c, 'h', 0.0, 0.30, 0.70, 3);
  addWindowRow(c, 'v', 0.0, 0.14, 0.60, 2);
  addWindowRow(c, 'v', 1.0, 0.14, 0.60, 2);

  addStair(c, 0.04, 0.77, 0.15, 0.18, -Math.PI * 0.5, 9, 'up', '城垛');

  addFurniture(c, 'round_table', 0.50, 0.13, 0.13, 0.13, 0, cmd.id, '沙盘桌');
  addFurniture(c, 'desk', 0.34, 0.10, 0.09, 0.07, 0, cmd.id);
  for (let i = 0; i < 3; i += 1) {
    addFurniture(c, 'weapon_rack', 0.11, 0.16 + i * 0.20, 0.14, 0.06, 0, armory.id);
    addFurniture(c, 'bed', 0.88, 0.15 + i * 0.20, 0.14, 0.11, 0, barracks.id);
  }
  addFurniture(c, 'fountain', 0.50, 0.49, 0.08, 0.10, 0, yard.id);
  addFurniture(c, 'weapon_rack', 0.34, 0.86, 0.10, 0.06, 0, gate.id);
  addFurniture(c, 'crate', 0.85, 0.82, 0.08, 0.08, 0, seStorage.id);
  addFurniture(c, 'barrel', 0.93, 0.90, 0.06, 0.08, 0, seStorage.id);
}

function buildMarketPlan(c: FloorplanBuildContext): void {
  addWall(c, 0, 0, 1, 0, true);
  addWall(c, 1, 0, 1, 1, true);
  addWall(c, 1, 1, 0, 1, true);
  addWall(c, 0, 1, 0, 0, true);

  const hall = addRectRoom(c, '交易大厅', 'market_hall', 0.24, 0.24, 0.52, 0.52, 'tile');
  const council = addRectRoom(c, '议事大厅', 'council', 0.24, 0.0, 0.52, 0.24, 'carpet');
  const office = addRectRoom(c, '账房与布告厅', 'office', 0.0, 0.0, 0.24, 0.76, 'wood');
  const storage = addRectRoom(c, '货运仓库', 'storage', 0.76, 0.0, 0.24, 0.76, 'stone');
  const porch = addRectRoom(c, '南门廊', 'main_hall', 0.24, 0.76, 0.52, 0.24, 'stone');
  const swStair = addRectRoom(c, '侧翼阶梯', 'stairwell', 0.0, 0.76, 0.24, 0.24, 'stone');
  const seRoom = addRectRoom(c, '金库密室', 'storage', 0.76, 0.76, 0.24, 0.24, 'slate');

  addWall(c, 0.24, 0, 0.24, 1.0, false);
  addWall(c, 0.76, 0, 0.76, 1.0, false);
  addWall(c, 0.24, 0.24, 0.76, 0.24, false);
  addWall(c, 0.0, 0.76, 1.0, 0.76, false);

  addOpening(c, 'double_door', 0.50, 1.0, 'h', 3.4, true, { toRoomId: porch.id });
  addOpening(c, 'arch', 0.50, 0.76, 'h', 3.6, false, { fromRoomId: porch.id, toRoomId: hall.id });
  addOpening(c, 'arch', 0.50, 0.24, 'h', 2.4, false, { fromRoomId: hall.id, toRoomId: council.id });
  addOpening(c, 'door', 0.24, 0.50, 'v', 1.8, false, { fromRoomId: office.id, toRoomId: hall.id });
  addOpening(c, 'door', 0.76, 0.50, 'v', 2.0, false, { fromRoomId: hall.id, toRoomId: storage.id });
  addOpening(c, 'door', 0.24, 0.88, 'v', 1.6, false, { fromRoomId: swStair.id, toRoomId: porch.id });
  addOpening(c, 'door', 0.88, 0.76, 'h', 1.4, false, { fromRoomId: storage.id, toRoomId: seRoom.id });
  addWindowRow(c, 'h', 0.0, 0.28, 0.72, 3);
  addWindowRow(c, 'v', 0.0, 0.12, 0.65, 3);

  addStair(
    c,
    0.04,
    0.80,
    0.15,
    0.16,
    0,
    8,
    c.categoryLabel === 'black_market' ? 'down' : 'up',
    c.categoryLabel === 'black_market' ? '地窟' : '二层',
  );

  for (let i = 0; i < 3; i += 1) {
    const v = 0.36 + i * 0.14;
    addPillar(c, 0.36, v, 9);
    addPillar(c, 0.64, v, 9);
  }
  addFurniture(c, 'bar_counter', 0.50, 0.34, 0.26, 0.06, 0, hall.id, '委托柜台');
  addFurniture(c, 'round_table', 0.44, 0.57, 0.09, 0.12, 0, hall.id);
  addFurniture(c, 'round_table', 0.58, 0.57, 0.09, 0.12, 0, hall.id);
  addFurniture(c, 'long_table', 0.50, 0.12, 0.26, 0.08, 0, council.id);
  addFurniture(c, 'desk', 0.12, 0.22, 0.11, 0.07, 0, office.id);
  addFurniture(c, 'bookshelf', 0.05, 0.50, 0.04, 0.22, 0, office.id);
  addFurniture(c, 'crate', 0.85, 0.18, 0.09, 0.10, 0, storage.id);
  addFurniture(c, 'crate', 0.92, 0.40, 0.08, 0.12, 0, storage.id);
  addFurniture(c, 'barrel', 0.85, 0.58, 0.07, 0.09, 0, storage.id);
  addFurniture(c, 'crate', 0.88, 0.88, 0.10, 0.10, 0, seRoom.id);
  addFurniture(c, 'statue', 0.36, 0.88, 0.04, 0.05, 0, porch.id);
  addFurniture(c, 'statue', 0.64, 0.88, 0.04, 0.05, 0, porch.id);
}

function buildHouseOrShopPlan(c: FloorplanBuildContext): void {
  addWall(c, 0, 0, 1, 0, true);
  addWall(c, 1, 0, 1, 1, true);
  addWall(c, 1, 1, 0, 1, true);
  addWall(c, 0, 1, 0, 0, true);

  const isSmith = c.archetype === 'smith';
  const isHospital = c.archetype === 'hospital';

  const court = addRectRoom(c, '后院天井', 'courtyard', 0.52, 0.0, 0.48, 0.34, 'garden');
  const master = addRectRoom(c, isHospital ? '隔离病房' : '内室卧房', 'chamber', 0.0, 0.0, 0.52, 0.34, 'wood');
  const work = addRectRoom(
    c,
    isSmith ? '锻造炉间' : isHospital ? '诊疗室' : '作坊间',
    'workshop',
    0.0,
    0.34,
    0.48,
    0.66,
    isSmith ? 'stone' : 'tile',
  );
  const dining = addRectRoom(c, isHospital ? '药剂配制间' : '起居餐厅', 'dining', 0.48, 0.34, 0.52, 0.34, 'wood');
  const shop = addRectRoom(c, isSmith ? '铁器铺面' : isHospital ? '候诊大厅' : '前厅铺面', 'shop_front', 0.48, 0.68, 0.52, 0.32, 'tile');

  addWall(c, 0, 0.34, 1.0, 0.34, false);
  addWall(c, 0.52, 0, 0.52, 0.34, false);
  addWall(c, 0.48, 0.34, 0.48, 1.0, false);
  addWall(c, 0.48, 0.68, 1.0, 0.68, false);

  addOpening(c, 'double_door', 0.74, 1.0, 'h', 2.4, true, { toRoomId: shop.id });
  addOpening(c, 'arch', 0.74, 0.68, 'h', 2.0, false, { fromRoomId: shop.id, toRoomId: dining.id });
  addOpening(c, 'door', 0.48, 0.52, 'v', 1.4, false, { fromRoomId: work.id, toRoomId: dining.id });
  addOpening(c, 'door', 0.48, 0.84, 'v', 1.4, false, { fromRoomId: work.id, toRoomId: shop.id });
  addOpening(c, 'door', 0.26, 0.34, 'h', 1.3, false, { fromRoomId: master.id, toRoomId: work.id });
  addOpening(c, 'door', 0.74, 0.34, 'h', 1.4, false, { fromRoomId: dining.id, toRoomId: court.id });
  addWindowRow(c, 'h', 0.0, 0.08, 0.44, 2);
  addWindowRow(c, 'h', 1.0, 0.08, 0.40, 2);
  addWindowRow(c, 'v', 1.0, 0.40, 0.94, 2);

  addStair(c, 0.82, 0.42, 0.14, 0.18, -Math.PI * 0.5, 7, 'up', '阁楼');

  // Furniture
  addFurniture(c, 'bar_counter', 0.74, 0.82, 0.24, 0.08, 0, shop.id, isHospital ? '分诊台' : '柜台');
  if (isSmith) {
    addFurniture(c, 'fireplace', 0.07, 0.56, 0.08, 0.20, 0, work.id, '锻炉');
    addFurniture(c, 'anvil', 0.24, 0.62, 0.10, 0.11, 0, work.id, '铁砧');
    addFurniture(c, 'barrel', 0.38, 0.84, 0.08, 0.10, 0, work.id);
    addFurniture(c, 'weapon_rack', 0.20, 0.90, 0.18, 0.06, 0, work.id);
  } else if (isHospital) {
    addFurniture(c, 'bed_infirmary', 0.14, 0.50, 0.14, 0.12, 0, work.id);
    addFurniture(c, 'bed_infirmary', 0.14, 0.78, 0.14, 0.12, 0, work.id);
    addFurniture(c, 'bed_infirmary', 0.34, 0.50, 0.14, 0.12, 0, work.id);
    addFurniture(c, 'bed_infirmary', 0.34, 0.78, 0.14, 0.12, 0, work.id);
    addFurniture(c, 'bed_infirmary', 0.18, 0.16, 0.14, 0.14, 0, master.id);
  } else {
    addFurniture(c, 'desk', 0.18, 0.56, 0.16, 0.10, 0, work.id);
    addFurniture(c, 'crate', 0.34, 0.82, 0.10, 0.12, 0, work.id);
    addFurniture(c, 'barrel', 0.14, 0.84, 0.08, 0.10, 0, work.id);
  }
  if (!isHospital) {
    addFurniture(c, 'bed', 0.16, 0.14, 0.14, 0.15, 0, master.id);
    addFurniture(c, 'desk', 0.38, 0.12, 0.10, 0.09, 0, master.id);
  }
  addFurniture(c, 'round_table', 0.64, 0.52, 0.13, 0.16, 0, dining.id);
  addFurniture(c, 'fountain', 0.76, 0.17, 0.11, 0.14, 0, court.id);
}

/* -------------------------------------------------------------------------- */
/* Public Generator Entry                                                     */
/* -------------------------------------------------------------------------- */

const ARCHETYPE_DIMENSIONS_METERS: Record<InteriorArchetype, [number, number]> = {
  palace: [72, 52],
  cathedral: [68, 48],
  tavern: [36, 28],
  academy: [56, 42],
  fortress: [52, 40],
  market: [54, 38],
  smith: [30, 24],
  hospital: [34, 26],
  house: [30, 24],
};

export interface InteriorPlanOptions {
  seed: string;
  buildingName?: string;
  landmarkCategory?: CityLandmarkCategory;
  width?: number;
  height?: number;
  floorLabel?: string;
}

export function buildInteriorFloorplanSpec(options: InteriorPlanOptions): InteriorFloorplanSpec {
  const rng = createPrng(options.seed).fork('interior-floorplan');
  const buildingName = options.buildingName?.trim() || '建筑室内平面';
  const { archetype, categoryLabel } = resolveInteriorArchetype(
    buildingName,
    options.landmarkCategory,
  );
  const [widthMeters, heightMeters] = ARCHETYPE_DIMENSIONS_METERS[archetype];
  const canvasW = options.width ?? DEFAULT_COORDINATE_WIDTH;
  const canvasH = options.height ?? DEFAULT_COORDINATE_HEIGHT;

  const ctx = createBuildCtx(
    buildingName,
    categoryLabel,
    archetype,
    widthMeters,
    heightMeters,
    canvasW,
    canvasH,
    rng,
  );

  switch (archetype) {
    case 'palace':
      buildPalacePlan(ctx);
      break;
    case 'cathedral':
      buildCathedralPlan(ctx);
      break;
    case 'tavern':
      buildTavernPlan(ctx);
      break;
    case 'academy':
      buildAcademyPlan(ctx);
      break;
    case 'fortress':
      buildFortressPlan(ctx);
      break;
    case 'market':
      buildMarketPlan(ctx);
      break;
    case 'smith':
    case 'hospital':
    case 'house':
    default:
      buildHouseOrShopPlan(ctx);
      break;
  }

  return {
    buildingName,
    category: categoryLabel,
    floorLabel: options.floorLabel ?? '1F',
    envelope: rectPoly(ctx.ox, ctx.oy, ctx.bw, ctx.bh),
    widthMeters,
    heightMeters,
    wallThickness: ctx.extWallThick,
    rooms: ctx.rooms,
    walls: ctx.walls,
    openings: ctx.openings,
    stairs: ctx.stairs,
    pillars: ctx.pillars,
    furniture: ctx.furniture,
  };
}

export function generateInteriorFloorplanDocument(ctx: MapGeneratorContext): MapDocumentV1 {
  const scaleKind: MapScaleKind = ctx.scaleKind ?? 'interior';
  const canvasW = ctx.childBounds?.width ?? DEFAULT_COORDINATE_WIDTH;
  const canvasH = ctx.childBounds?.height ?? DEFAULT_COORDINATE_HEIGHT;
  const landmarkCategory = ctx.interiorCategory ?? ctx.cityBlueprint?.landmarks?.[0]?.category;
  const buildingName =
    ctx.title?.trim() ||
    ctx.cityBlueprint?.landmarks?.[0]?.name ||
    '室内平面图';

  const interiorPlan = buildInteriorFloorplanSpec({
    seed: ctx.seed,
    buildingName,
    landmarkCategory,
    width: canvasW,
    height: canvasH,
    floorLabel: ctx.cityBlueprint?.tiers?.[0]?.shortCode ?? '1F',
  });

  const envW = Math.max(1, interiorPlan.envelope[1][0] - interiorPlan.envelope[0][0]);
  const metersPerUnit = ctx.metersPerUnit ?? interiorPlan.widthMeters / envW;

  const themeId: ThemeId = ctx.themeId ?? 'parchment-fantasy';
  const doc = generateDocument(
    ctx.seed,
    {
      template: 'blank-ocean',
      cellCount: 64,
      seaLevel: 0,
      roughness: 0.05,
      moisture: 0.4,
      realmCount: 0,
      settlementDensity: 0,
    },
    {
      title: buildingName,
      eraPreset: ctx.eraPreset,
      themeId,
    },
  );

  doc.scaleKind = scaleKind;
  doc.coordinateSystem.width = canvasW;
  doc.coordinateSystem.height = canvasH;
  doc.coordinateSystem.scale = {
    units: 'm',
    unitsPerLogicalUnit: Math.max(0.01, Math.min(20, Number(metersPerUnit.toFixed(4)))),
  };

  // Strict architectural canvas: hide all outdoor Voronoi/ocean/biome/border layers
  doc.view.layerVisibility = {
    terrain: false,
    biomes: false,
    water: false,
    realms: false,
    provinces: false,
    routes: false,
    settlements: false,
    labels: true,
    annotations: true,
    grid: true,
    decorations: false,
    contours: false,
    hypsometric: false,
    vegetation: false,
    farmland: false,
    reliefStamps: false,
  };

  doc.layers = {
    regions: [],
    realms: [],
    settlements: [],
    routes: [],
    annotations: [],
  };

  const zLayers = createDefaultBuildingZLayers();
  const primaryFloor = zLayers.find((z) => z.id === 'floor-1f' || z.zIndex === 1) ?? zLayers[0];
  doc.zLayers = zLayers;
  doc.verticalPortals = [];
  doc.view.activeZLayerId = primaryFloor?.id ?? 'floor-1f';

  const streetLayout: StreetLayoutScene = {
    settlementKind: 'landmark',
    style: 'rural_village',
    groundTint: themeId === 'dark-tactical' ? '#0f172a' : themeId === 'modern-atlas' ? '#eef2f6' : '#efe7d5',
    metersPerUnit,
    waterFeatures: [],
    streets: [],
    blocks: [],
    interiorPlan,
  };

  const extUsed = new Set<string>(doc.extensionsUsed ?? []);
  doc.extensions[STREET_LAYOUT_EXTENSION_KEY] =
    streetLayout as unknown as Record<string, unknown>;
  doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] = {
    [doc.view.activeZLayerId]: streetLayout,
  };
  extUsed.add(STREET_LAYOUT_EXTENSION_KEY);
  extUsed.add(STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY);

  if (
    ctx.atlasId !== undefined ||
    ctx.nodeId !== undefined ||
    ctx.worldKey !== undefined ||
    ctx.parentNodeId !== undefined ||
    ctx.parentAnchorRef !== undefined ||
    (ctx.boundaryAnchors && ctx.boundaryAnchors.length > 0)
  ) {
    const atlasExt: Record<string, unknown> = { ...(doc.extensions['wms.atlas'] ?? {}) };
    if (ctx.atlasId !== undefined) atlasExt.atlasId = ctx.atlasId;
    if (ctx.nodeId !== undefined) atlasExt.nodeId = ctx.nodeId;
    if (ctx.worldKey !== undefined) atlasExt.worldKey = ctx.worldKey;
    if (ctx.parentNodeId !== undefined) atlasExt.parentNodeId = ctx.parentNodeId;
    if (ctx.parentAnchorRef !== undefined) atlasExt.parentAnchorRef = deepClone(ctx.parentAnchorRef);
    if (ctx.boundaryAnchors && ctx.boundaryAnchors.length > 0) {
      atlasExt.boundaryAnchors = deepClone(ctx.boundaryAnchors);
    }
    doc.extensions['wms.atlas'] = atlasExt;
    extUsed.add('wms.atlas');
  }

  doc.extensionsUsed = Array.from(extUsed).sort();
  doc.timeline.base.state = {
    overrides: createEmptyOverrides(),
    layers: {
      regions: [],
      realms: [],
      settlements: [],
      routes: [],
      annotations: [],
    },
  };
  return doc;
}

export const INTERIOR_FLOORPLAN_PLUGIN: MapGeneratorPlugin = {
  id: INTERIOR_FLOORPLAN_GENERATOR_ID,
  label: '建筑室内平面图',
  supportedScales: ['interior', 'manor'],
  supportedZKinds: ['floor', 'subterranean', 'surface'],
  defaultParams: {
    template: 'blank-ocean',
    cellCount: 64,
    seaLevel: 0,
    roughness: 0.05,
    moisture: 0.4,
    realmCount: 0,
    settlementDensity: 0,
  },
  generate: generateInteriorFloorplanDocument,
};
