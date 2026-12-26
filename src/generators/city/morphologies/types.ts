/**
 * World Map Studio — City Morphology Plugin Interface (`src/generators/city/morphologies/types.ts`)
 *
 * Pure leaf types with zero circular dependencies, enabling Phase 1–3
 * morphology modules to be authored and composed independently.
 */

import type { Prng } from '../../../engine/prng';
import type {
  CityMorphology,
  CityMorphologySubtype,
  RenderedCityLandmark,
  StreetBlockZone,
  StreetBuildingFootprint,
  StreetCulDeSacHint,
  StreetDistrictLabel,
  StreetJunctionHint,
  StreetMarketStall,
  StreetSegment,
  StreetTreeDot,
  StreetWallRing,
  StreetWaterFeature,
} from '../../../schema/engine-contract';
import type { BBox, Vec2 } from '../../../schema/types';
import type {
  MorphologyBreathingProfile,
  ResolvedCityConfig,
} from '../cityConfigAndPalettes';
import type { CityElevationField } from '../cityTerrainContours';

export interface MorphologyHookContext {
  readonly config: ResolvedCityConfig;
  readonly subtype: CityMorphologySubtype;
  readonly width: number;
  readonly height: number;
  readonly bounds: BBox;
  readonly center: Vec2;
  readonly cx: number;
  readonly cy: number;
  readonly rx: number;
  readonly ry: number;
  readonly metersPerUnit: number;
  readonly rng: Prng;
  readonly waterFeatures: StreetWaterFeature[];
  readonly streets: StreetSegment[];
  readonly walls: StreetWallRing[];
  readonly blocks: StreetBlockZone[];
  readonly suburbZones: StreetBlockZone[];
  readonly landmarks: RenderedCityLandmark[];
  readonly trees: StreetTreeDot[];
  readonly districtLabels: StreetDistrictLabel[];
  readonly marketStalls: StreetMarketStall[];
  readonly junctions: StreetJunctionHint[];
  readonly culDeSacs: StreetCulDeSacHint[];
  elevationField?: CityElevationField;
}

export interface CityMorphologyModule {
  readonly id: CityMorphology;
  readonly profile: MorphologyBreathingProfile;
  /** Runs after macro water, walls, and arterial roads are built. */
  postProcessMacro?(ctx: MorphologyHookContext): void;
  /** Runs after urban blocks, courtyards, and district labels are planned. */
  postProcessBlocks?(ctx: MorphologyHookContext): void;
  /** Runs after building footprints are synthesized for post-tag/refinement hooks. */
  postProcessBuildings?(
    ctx: MorphologyHookContext,
    buildings: StreetBuildingFootprint[],
  ): void;
}
