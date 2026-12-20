/**
 * World Map Studio — React State & Tool Types (`src/state/types.ts`)
 */

import type {
  AnnotationKind,
  AppMode,
  BiomeId,
  EmbedControlsMode,
  GeneratorParams,
  RouteKind,
  SettlementKind,
  Vec2,
} from '../schema';

export type StudioTool =
  | 'select'
  | 'settlement'
  | 'route'
  | 'annotation'
  | 'terrain'
  | 'realm';

export type TerrainBrushMode = 'raise' | 'lower' | 'set_biome';

export type AnnotationPresetKind = 'pin' | 'warning' | 'battle' | 'label';

export type SelectableLayer =
  | 'settlements'
  | 'routes'
  | 'realms'
  | 'regions'
  | 'annotations'
  | 'overlays';

export interface EntitySelection {
  layer: SelectableLayer;
  entityId: string;
}

export interface RouteDraftState {
  fromId: string | null;
  fromPoint: Vec2;
  fromLabel: string;
}

export interface PendingRegenerateState {
  seed: string;
  params: GeneratorParams;
  title?: string;
  description: string;
  closeDrawerOnSuccess?: boolean;
}

export interface PendingSnapshotSwitchState {
  targetSnapshotId: string;
  targetLabel: string;
  activeSnapshotId: string;
  activeLabel: string;
  resumePlayback?: boolean;
}

export interface StudioToast {
  id: number;
  message: string;
  tone: 'info' | 'success' | 'warning' | 'error';
}

export type SaveIndicatorState = 'idle' | 'saving' | 'saved' | 'error';

export type ImportExportTab = 'project' | 'png' | 'svg' | 'geojson' | 'embed';

export type LeftPanelTab = 'generate' | 'layers';

export interface ToolSettings {
  settlementKind: SettlementKind;
  routeKind: RouteKind;
  annotationKind: AnnotationKind;
  annotationPreset: AnnotationPresetKind;
  terrainBrushMode: TerrainBrushMode;
  terrainBrushBiome: BiomeId;
  terrainBrushRadius: number;
  realmBrushTargetId: string | null;
  realmBrushRadius: number;
  touchDrawLocked: boolean;
}

export interface StudioRuntimeConfig {
  mode: AppMode;
  controls: EmbedControlsMode;
  parentOrigin?: string;
  locale: 'zh-CN' | 'en-US';
  initialFocus?: string;
  initialSnapshot?: string;
  explicitSeedProvided: boolean;
}
