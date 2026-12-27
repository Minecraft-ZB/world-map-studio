import type { Waterfront } from '../../schema/geography';
import type { SkySite } from '../../schema/engine-contract';
import type { AnchorKind } from '../../schema/geography';
import type { PreferredRoadPair } from '../pathfinding';

export interface TerrainRaster {
  width: number;
  height: number;
  land: Uint8Array;
  ice: Uint8Array;
  groups?: Int32Array;
}

export interface GeographySite {
  name: string;
  kind: AnchorKind;
  nx: number;
  ny: number;
  realm?: string;
  parentName?: string;
  summary?: string;
  waterfront?: Waterfront;
  lakeName?: string;
  watercourse?: string;
  bank?: 'north'|'south'|'east'|'west';
  sky?: SkySite;
}

export interface ReconstructionPlan {
  sites: GeographySite[];
  preferredPairs: PreferredRoadPair[];
  aspect?: number;
  widthKm?: number;
}
