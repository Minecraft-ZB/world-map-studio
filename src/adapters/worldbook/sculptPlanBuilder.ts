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
  const pts: Vec2[] = [];
  const count = 10;
  for (let i = 0; i < count; i += 1) {
    const angle = (i / count) * Math.PI * 2;
    const wobble = 0.82 + 0.34 * Math.abs(Math.sin(angle * 2 + seed * 1.37));
    const rx = radius * 1.15 * wobble;
    const ry = radius * 0.82 * wobble;
    pts.push([round2(center[0] + Math.cos(angle) * rx), round2(center[1] + Math.sin(angle) * ry)]);
  }
  return pts;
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
        radius: round2(clamp(diag * (isPeak ? 0.065 : 0.09), 48, 175)),
        kind: isPeak ? 'peak' : 'mountain',
        intensity: isPeak ? 0.94 : 0.84,
      });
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
        radius: round2(clamp(diag * 0.135, 85, 255)),
        kind: 'sea',
        intensity: 0.88,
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

    // 2. Biome zones
    const biome = BIOME_ANCHOR_MAP[a.kind];
    if (biome) {
      biomeZones.push({
        name: a.name,
        position: pos,
        radius: round2(
          clamp(
            diag * (a.kind === 'mountain' ? 0.055 : 0.082),
            a.kind === 'mountain' ? 36 : 52,
            165,
          ),
        ),
        biome,
      });
    }

    // 3. Lakes & River Seed Anchors (traced strictly downhill on sculpted elevation in generator.ts)
    if (a.kind === 'lake') {
      const lakeRadius = clamp(diag * 0.022, 16, 46);
      lakes.push({
        name: a.name,
        polygon: buildOrganicLakePolygon(pos, lakeRadius, i + 1),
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
      if (stlKind !== 'port' && elevationAnchors.length < 96) {
        // Gentle local land support so inland settlements don't sink on blank-ocean canvas
        elevationAnchors.push({
          name: a.name,
          position: pos,
          radius: round2(clamp(diag * 0.048, 32, 95)),
          kind: 'continent',
          intensity: 0.28,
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
    const preferredRoutePairs: PreferredRoadPair[] = index.routes.map((r) => ({
      fromName: r.fromName,
      toName: r.toName,
      kind: r.kind,
    }));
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
    ...(macroSlope ? { macroSlope } : {}),
    ...(elevationAnchors.length > 0 ? { elevationAnchors } : {}),
    ...(biomeZones.length > 0 ? { biomeZones } : {}),
    ...(riverSeedAnchors.length > 0 ? { riverSeedAnchors } : {}),
    skipSyntheticRivers: Boolean(options?.hasBackdrop && !options?.forceSculptOnBackdrop),
    ...(lakes.length > 0 ? { lakes } : {}),
    ...(scaleConfig ? { scaleOverride: scaleConfig } : {}),
  };

  const preferredRoutePairs: PreferredRoadPair[] = index.routes.map((r) => ({
    fromName: r.fromName,
    toName: r.toName,
    kind: r.kind,
  }));

  return {
    sculptInput,
    settlementsToCreate,
    realmsToCreate,
    preferredRoutePairs,
    ...(scaleConfig ? { scaleConfig } : {}),
  };
}
