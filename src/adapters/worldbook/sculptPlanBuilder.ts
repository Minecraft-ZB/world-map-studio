/**
 * World Map Studio — Zero-Cost One-Click World Geography Sculpt Plan Builder & Anchor Projection
 *
 * Pure TypeScript, zero DOM / React dependencies.
 */

import type {
  GeographySculptInput,
  GeographySculptMacroSlope,
  PreferredRoadPair,
  SculptBiomeZone,
  SculptElevationAnchor,
} from '../../engine';
import type {
  BBox,
  BiomeId,
  MapScaleConfig,
  SettlementCreateInput,
  SettlementKind,
  Vec2,
} from '../../schema';
import {
  type WorldbookAnchorKind,
  type WorldbookGeoIndex,
  type WorldbookGeographySculptPlan,
  SETTLEMENT_ANCHOR_KINDS,
  clamp,
  round2,
  round4,
  normalizeNameKey,
} from './types';

/* -------------------------------------------------------------------------- */
/* 8. Zero-Cost One-Click World Sculpt Plan from Worldbook                    */
/* -------------------------------------------------------------------------- */

const BIOME_ANCHOR_MAP: Partial<Record<WorldbookAnchorKind, BiomeId>> = {
  forest: 'temperate_forest',
  taiga: 'taiga',
  tropical_forest: 'tropical_forest',
  desert: 'desert',
  wetland: 'wetland',
  tundra: 'tundra',
  snow: 'snow',
  farmland: 'farmland',
  plains: 'grassland',
  mountain: 'mountain',
};

function mapAnchorKindToSettlementKind(kind: WorldbookAnchorKind): SettlementKind | null {
  switch (kind) {
    case 'capital':
    case 'city':
    case 'town':
    case 'village':
    case 'fortress':
    case 'port':
    case 'airport':
    case 'ruin':
    case 'landmark':
      return kind;
    default:
      return null;
  }
}

function defaultImportanceForKind(kind: SettlementKind): number {
  switch (kind) {
    case 'capital':
      return 5;
    case 'city':
      return 4;
    case 'port':
    case 'fortress':
    case 'airport':
      return 3;
    case 'town':
    case 'landmark':
      return 3;
    default:
      return 2;
  }
}

function buildOrganicLakePolygon(center: Vec2, radius: number, seed: number): Vec2[] {
  // 20-vertex multi-harmonic natural shoreline (organic bays, coves & peninsulas) followed by
  // 1 closed Chaikin corner-cutting pass -> 40 smooth vertices (>= 32 guaranteed!).
  const baseCount = 20;
  const rot = (((seed * 1.61803398875) % 1) + 1) % 1 * Math.PI * 2;
  const cosR = Math.cos(rot);
  const sinR = Math.sin(rot);
  const aspectX = 1.0 + 0.06 * Math.sin(seed * 2.13);
  const aspectY = 0.47 + 0.10 * Math.cos(seed * 1.71);
  const p1 = seed * 1.37;
  const p2 = seed * 2.51 + 0.8;
  const p3 = seed * 3.19 + 1.7;
  const p4 = seed * 4.07 + 2.4;

  const control: Vec2[] = [];
  for (let i = 0; i < baseCount; i += 1) {
    const a = (i / baseCount) * Math.PI * 2;
    const harmonic =
      1.0 +
      0.16 * Math.sin(a * 2 + p1) +
      0.11 * Math.cos(a * 3 + p2) +
      0.065 * Math.sin(a * 4 + p3) +
      0.04 * Math.cos(a * 5 + p4);
    const lx = Math.cos(a) * radius * aspectX * harmonic;
    const ly = Math.sin(a) * radius * aspectY * harmonic;
    control.push([
      center[0] + lx * cosR - ly * sinR,
      center[1] + lx * sinR + ly * cosR,
    ]);
  }

  const pts: Vec2[] = [];
  for (let i = 0; i < control.length; i += 1) {
    const a = control[i];
    const b = control[(i + 1) % control.length];
    pts.push(
      [round2(0.75 * a[0] + 0.25 * b[0]), round2(0.75 * a[1] + 0.25 * b[1])],
      [round2(0.25 * a[0] + 0.75 * b[0]), round2(0.25 * a[1] + 0.75 * b[1])],
    );
  }
  const extent = Math.max(...pts.map(([x, y]) => Math.hypot(x - center[0], y - center[1])));
  return pts.map(([x, y]) => [
    center[0] + (x - center[0]) * radius / extent,
    center[1] + (y - center[1]) * radius / extent,
  ]);
}

function transportPairs(index: WorldbookGeoIndex): PreferredRoadPair[] {
  return index.routes.map(({fromName,toName,kind,summary=''}):PreferredRoadPair => {
    const pair: PreferredRoadPair={fromName,toName,kind};
    if ((kind==='road'||kind==='railway') && !/(?:无|没有|缺少|废弃|断|毁|规划中|禁止).{0,4}(桥|隧道)|\bno (?:bridge|tunnel)/i.test(summary)) {
      if (/跨海大?桥|桥梁|栈桥|大桥|bridge\b/i.test(summary)) pair.crossing='bridge';
      else if (/水下隧道|海底隧道|跨海隧道|undersea tunnel/i.test(summary)) pair.crossing='tunnel';
    }
    return pair;
  });
}

/**
 * Converts a `WorldbookGeoIndex` into a zero-cost one-click geography sculpt plan
 * (`GeographySculptInput` + settlements + realms + preferred intercity route pairs + scale),
 * mapping normalized `(nx, ny)` coordinates into `backdropBounds` (when present) or
 * `[0, 0, sceneWidth, sceneHeight]`.
 *
 * Emits `riverSeedAnchors` for true steepest-descent downhill hydrology inside
 * `sculptGeographyFromFeatures` (never synthetic 3-point arcs) and sets
 * `skipSyntheticRivers: true` whenever `options?.hasBackdrop === true`.
 */
export function buildGeographySculptPlanFromWorldbook(
  index: WorldbookGeoIndex,
  sceneWidth: number,
  sceneHeight: number,
  backdropBounds?: BBox,
  options?: { hasBackdrop?: boolean; forceSculptOnBackdrop?: boolean },
): WorldbookGeographySculptPlan {
  const safeW = Math.max(1, Number.isFinite(sceneWidth) ? sceneWidth : 1600);
  const safeH = Math.max(1, Number.isFinite(sceneHeight) ? sceneHeight : 1000);
  const bounds: BBox = backdropBounds
    ? [
        Math.min(backdropBounds[0], backdropBounds[2]),
        Math.min(backdropBounds[1], backdropBounds[3]),
        Math.max(backdropBounds[0], backdropBounds[2]),
        Math.max(backdropBounds[1], backdropBounds[3]),
      ]
    : [0, 0, safeW, safeH];

  const bx0 = bounds[0];
  const by0 = bounds[1];
  const bw = Math.max(1, bounds[2] - bx0);
  const bh = Math.max(1, bounds[3] - by0);
  const diag = Math.hypot(bw, bh);
  const safeSemanticOnly =
    options?.hasBackdrop === true && !options?.forceSculptOnBackdrop;

  const toWorld = (nx: number, ny: number): Vec2 => [
    round2(bx0 + clamp(nx, 0, 1) * bw),
    round2(by0 + clamp(ny, 0, 1) * bh),
  ];

  const elevationAnchors: SculptElevationAnchor[] = [];
  const biomeZones: SculptBiomeZone[] = [];
  const riverSeedAnchors: Array<{ name?: string; position: Vec2 }> = [];
  const lakes: Array<{ name?: string; polygon: Vec2[] }> = [];
  const settlementsToCreate: SettlementCreateInput[] = [];
  const realmsToCreate: Array<{ name: string; position: Vec2; summary?: string }> = [];

  const seenSettlementKeys = new Set<string>();
  const seenRealmKeys = new Set<string>();
  const childPositionsByParent = new Map<string, { displayName: string; pts: Vec2[] }>();

  for (let i = 0; i < index.anchors.length; i += 1) {
    const a = index.anchors[i];
    const pos = toWorld(a.nx, a.ny);

    // Track parent polity cluster centroids in case no explicit polity anchor exists
    if (a.parentName && SETTLEMENT_ANCHOR_KINDS.has(a.kind)) {
      const pKey = normalizeNameKey(a.parentName);
      if (pKey) {
        const group = childPositionsByParent.get(pKey) ?? {
          displayName: a.parentName,
          pts: [],
        };
        group.pts.push(pos);
        childPositionsByParent.set(pKey, group);
      }
    }

    // 1. Elevation sculpting anchors
    if (a.kind === 'mountain') {
      const isPeak = /(?:主峰|高峰|雪峰|最高峰|火山|peak|volcano)/i.test(
        `${a.rawCategory ?? ''} ${a.name}`,
      );
      elevationAnchors.push({
        name: a.name,
        position: pos,
        radius: round2(clamp(diag * (isPeak ? 0.068 : 0.092), 52, 175)),
        kind: isPeak ? 'peak' : 'mountain',
        intensity: isPeak ? 0.94 : 0.86,
      });
    } else if (a.kind === 'snow') {
      // Physical Snowline Rule: never stamp circular flat 'snow' on warm mid/south lowlands;
      // uplift mid/south snow anchors into an alpine snow-peak cordillera above local snowline!
      if (a.ny >= 0.14) {
        elevationAnchors.push({
          name: a.name,
          position: pos,
          radius: round2(clamp(diag * 0.075, 55, 160)),
          kind: 'peak',
          intensity: 0.95,
        });
      }
    } else if (a.kind === 'tundra') {
      // Mid/south tundra sits physically on a cool elevated highland plateau rather than warm plains
      if (a.ny >= 0.35) {
        elevationAnchors.push({
          name: a.name,
          position: pos,
          radius: round2(clamp(diag * 0.095, 62, 180)),
          kind: 'plateau',
          intensity: 0.58,
        });
      }
    } else if (a.kind === 'plateau') {
      elevationAnchors.push({
        name: a.name,
        position: pos,
        radius: round2(clamp(diag * 0.115, 70, 215)),
        kind: 'plateau',
        intensity: 0.68,
      });
    } else if (a.kind === 'hill') {
      elevationAnchors.push({
        name: a.name,
        position: pos,
        radius: round2(clamp(diag * 0.072, 46, 135)),
        kind: 'hill',
        intensity: 0.46,
      });
    } else if (a.kind === 'basin') {
      const isValley = /(?:峡谷|河谷|裂谷|valley|canyon|rift)/i.test(
        `${a.rawCategory ?? ''} ${a.name}`,
      );
      elevationAnchors.push({
        name: a.name,
        position: pos,
        radius: round2(clamp(diag * 0.075, 45, 145)),
        kind: isValley ? 'valley' : 'basin',
        intensity: 0.42,
      });
    } else if (a.kind === 'sea') {
      elevationAnchors.push({
        name: a.name,
        position: pos,
        radius: round2(clamp(diag * 0.021, 18, 46)),
        kind: 'sea',
        intensity: 0.78,
      });
    } else if (a.kind === 'continent' || a.kind === 'island') {
      elevationAnchors.push({
        name: a.name,
        position: pos,
        radius: round2(
          clamp(diag * (a.kind === 'island' ? 0.062 : 0.19), a.kind === 'island' ? 40 : 120, 340),
        ),
        kind: 'continent',
        intensity: a.kind === 'island' ? 0.54 : 0.64,
      });
    } else if (a.kind === 'polity' || a.kind === 'province') {
      elevationAnchors.push({
        name: a.name,
        position: pos,
        radius: round2(clamp(diag * (a.kind === 'polity' ? 0.105 : 0.075), 55, 195)),
        kind: 'continent',
        intensity: 0.36,
      });
    }

    // 2. Biome zones (skip circular 'mountain' biome circles & warm-lowland 'snow' stamps —
    // sculpted cordillera elevation & physical snowline classify mountain/snow along exact ridges!)
    if (/山|峰|岭|脉|岳|高原/.test(a.name) && a.kind !== 'mountain' && (a.kind !== 'snow' || a.ny < 0.14)) {
      elevationAnchors.push({ name: a.name, kind: 'mountain', position: pos,
        radius: clamp(diag * 0.05, 44, 110), intensity: 0.76 });
    }
    const biome = BIOME_ANCHOR_MAP[a.kind];
    if (biome && a.kind !== 'mountain') {
      if (a.kind === 'snow' && a.ny >= 0.14) {
        // Already uplifted as alpine peak cordillera above; let physical snowline paint snow naturally
      } else {
        biomeZones.push({
          name: a.name,
          position: pos,
          radius: round2(clamp(diag * 0.082, 52, 165)),
          biome,
        });
      }
    }

    // 3. Lakes & River Seed Anchors (traced strictly downhill on sculpted elevation in generator.ts)
    if (a.kind === 'lake') {
      const lakeRadius = clamp(diag * (0.008 + 0.003 * Math.sin(i * 2.17)), 8, 22);
      lakes.push({
        name: a.name,
        polygon: buildOrganicLakePolygon(pos, lakeRadius, i + 1),
      });
      // Ensure every inland lake sits inside a real terrestrial basin rim (never floating in open ocean)
      elevationAnchors.push({
        name: `${a.name}盆地`,
        position: pos,
        radius: round2(clamp(lakeRadius * 2.4, 48, 112)),
        kind: 'continent',
        intensity: 0.36,
      });
    } else if (a.kind === 'river') {
      riverSeedAnchors.push({ name: a.name, position: pos });
    }

    // 4. Settlements
    const stlKind = mapAnchorKindToSettlementKind(a.kind);
    if (stlKind) {
      const sKey = normalizeNameKey(a.name);
      if (sKey && !seenSettlementKeys.has(sKey)) {
        seenSettlementKeys.add(sKey);
        const summaryParts: string[] = [];
        if (a.parentName) summaryParts.push(`属 ${a.parentName}`);
        if (a.summary) summaryParts.push(a.summary);
        settlementsToCreate.push({
          name: a.name,
          kind: stlKind,
          status: stlKind === 'ruin' ? 'ruined' : 'thriving',
          position: pos,
          importance: defaultImportanceForKind(stlKind),
          summary: summaryParts.join(' · ') || undefined,
          source: 'manual',
        });
      }
      if (stlKind !== 'port') {
        // Reliable terrestrial land support so inland capitals/cities/towns never sink under sea craters
        const isMajorHub = stlKind === 'capital' || stlKind === 'city' || stlKind === 'fortress';
        elevationAnchors.push({
          name: a.name,
          position: pos,
          radius: round2(clamp(diag * (isMajorHub ? 0.062 : 0.048), isMajorHub ? 48 : 34, isMajorHub ? 115 : 92)),
          kind: 'continent',
          intensity: isMajorHub ? 0.38 : 0.32,
        });
      }
    }

    // 5. Realms
    if (a.kind === 'polity') {
      const rKey = normalizeNameKey(a.name);
      if (rKey && !seenRealmKeys.has(rKey)) {
        seenRealmKeys.add(rKey);
        realmsToCreate.push({
          name: a.name,
          position: pos,
          ...(a.summary ? { summary: a.summary } : {}),
        });
      }
    }
  }

  // Synthesize missing realm centroids from grouped child settlements (>= 2 settlements under a parent polity)
  for (const [pKey, group] of childPositionsByParent.entries()) {
    if (seenRealmKeys.has(pKey) || group.pts.length < 2) continue;
    seenRealmKeys.add(pKey);
    const avgX = group.pts.reduce((s, p) => s + p[0], 0) / group.pts.length;
    const avgY = group.pts.reduce((s, p) => s + p[1], 0) / group.pts.length;
    realmsToCreate.push({
      name: group.displayName,
      position: [round2(avgX), round2(avgY)],
    });
  }

  // Compute scale override from `canvasScale`
  let scaleConfig: MapScaleConfig | undefined;
  if (index.canvasScale) {
    const cs = index.canvasScale;
    const totalWidthKm =
      cs.spanWidthKm ??
      (cs.pixelWidth && cs.kmPerPx ? cs.pixelWidth * cs.kmPerPx : undefined);
    const totalHeightKm =
      cs.spanHeightKm ??
      (cs.pixelHeight && cs.kmPerPx ? cs.pixelHeight * cs.kmPerPx : undefined);

    if (totalWidthKm && totalWidthKm > 0) {
      scaleConfig = {
        units: 'km',
        unitsPerLogicalUnit: round4(totalWidthKm / bw),
      };
    } else if (totalHeightKm && totalHeightKm > 0) {
      scaleConfig = {
        units: 'km',
        unitsPerLogicalUnit: round4(totalHeightKm / bh),
      };
    }
  }

  if (safeSemanticOnly) {
    // Backdrop-safe semantic empower: preserve user artwork completely!
    // Return scaleConfig, non-duplicate settlements, realms & preferred routes ONLY.
    const sculptInput: GeographySculptInput = {
      baseLandFill: false,
      elevationAnchors: [],
      biomeZones: [],
      lakes: [],
      riverSeedAnchors: [],
      skipSyntheticRivers: true,
      ...(scaleConfig ? { scaleOverride: scaleConfig } : {}),
    };
    const preferredRoutePairs = transportPairs(index);
    return {
      sculptInput,
      settlementsToCreate,
      realmsToCreate,
      preferredRoutePairs,
      ...(scaleConfig ? { scaleConfig } : {}),
    };
  }

  const macroSlope: GeographySculptMacroSlope | undefined =
    index.macroRelief.westToEast !== undefined ||
    index.macroRelief.northToSouth !== undefined ||
    index.macroRelief.centerUplift !== undefined ||
    index.macroRelief.coastalRing !== undefined
      ? {
          ...(index.macroRelief.westToEast !== undefined
            ? { westToEast: index.macroRelief.westToEast }
            : {}),
          ...(index.macroRelief.northToSouth !== undefined
            ? { northToSouth: index.macroRelief.northToSouth }
            : {}),
          ...(index.macroRelief.centerUplift !== undefined
            ? { centerUplift: index.macroRelief.centerUplift }
            : {}),
          ...(index.macroRelief.coastalRing !== undefined
            ? { coastalRing: index.macroRelief.coastalRing }
            : {}),
        }
      : undefined;

  const hasLandFeatures =
    elevationAnchors.some((a) => a.kind !== 'sea') ||
    biomeZones.length > 0 ||
    settlementsToCreate.length > 0 ||
    macroSlope !== undefined;

  const sculptInput: GeographySculptInput = {
    baseLandFill: hasLandFeatures,
    settlementSites: settlementsToCreate.map(({ kind, position }) => ({ kind, position })),
    ...(macroSlope ? { macroSlope } : {}),
    ...(elevationAnchors.length > 0 ? { elevationAnchors } : {}),
    ...(biomeZones.length > 0 ? { biomeZones } : {}),
    ...(riverSeedAnchors.length > 0 ? { riverSeedAnchors } : {}),
    skipSyntheticRivers: Boolean(options?.hasBackdrop && !options?.forceSculptOnBackdrop),
    ...(lakes.length > 0 ? { lakes } : {}),
    ...(scaleConfig ? { scaleOverride: scaleConfig } : {}),
  };

  const preferredRoutePairs = transportPairs(index);
  return {
    sculptInput,
    settlementsToCreate,
    realmsToCreate,
    preferredRoutePairs,
    ...(scaleConfig ? { scaleConfig } : {}),
  };
}
