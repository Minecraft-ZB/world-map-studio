/**
 * World Map Studio — React State & Tool Types (`src/state/types.ts`)
 */

import type {
  AiAutoExtractionMode,
  AiAutoExtractionProgress,
  RunAutoAiMapExtractionSummary,
} from '../adapters';
import type {
  AnnotationKind,
  AppMode,
  BathymetryZone,
  BiomeId,
  EmbedControlsMode,
  GeneratorParams,
  RoadDensityTier,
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

export type TerrainBrushMode =
  | 'raise'
  | 'hill'
  | 'plain'
  | 'lower'
  | 'smooth'
  | 'set_biome'
  | 'river'
  | 'lake';

export type RealmToolMode = 'brush' | 'polygon' | 'wand' | 'eraser';

export type TerritoryEditTarget = 'realm' | 'province';

export type BackdropImportMode = 'clean-canvas' | 'replace-only';

export type AnnotationPresetKind = 'pin' | 'warning' | 'battle' | 'label';

export type SelectableLayer =
  | 'settlements'
  | 'routes'
  | 'realms'
  | 'provinces'
  | 'regions'
  | 'annotations'
  | 'overlays';

export interface TwoPointCalibrationState {
  active: boolean;
  pointA: Vec2 | null;
  pointB: Vec2 | null;
}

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

export interface PendingBackdropReplaceState {
  file: File;
  mode: BackdropImportMode;
  autoSwitchTracing?: boolean;
  preserveUndo?: boolean;
  title: string;
  description: string;
}

export interface PendingSnapshotSwitchState {
  targetSnapshotId: string;
  targetLabel: string;
  activeSnapshotId: string;
  activeLabel: string;
  resumePlayback?: boolean;
}

export interface StudioToastAction {
  label: string;
  onClick: () => void | Promise<void>;
}

export interface StudioToast {
  id: number;
  message: string;
  tone: 'info' | 'success' | 'warning' | 'error';
  action?: StudioToastAction;
}

export type SaveIndicatorState = 'idle' | 'saving' | 'saved' | 'error';

export type PersistenceErrorKind =
  | 'quota'
  | 'transaction'
  | 'validation'
  | 'unknown';

export type ImportExportTab = 'project' | 'png' | 'svg' | 'geojson' | 'embed';

export type LeftPanelTab = 'generate' | 'layers';

export type GenerateDrawerTab = 'backdrop' | 'generate';

export type LayersDrawerTab = 'layers' | 'atlas';

export type BackdropImportStage =
  | 'idle'
  | 'reading'
  | 'overview'
  | 'tiling'
  | 'done'
  | 'error';

export interface BackdropImportState {
  stage: BackdropImportStage;
  percent: number;
  fileName?: string;
  error?: string;
}

export interface BathymetryHoverInfo {
  depthMeters: number;
  zone: BathymetryZone;
  worldPoint: Vec2;
}

export interface ToolSettings {
  settlementKind: SettlementKind;
  routeKind: RouteKind;
  roadDensity: RoadDensityTier;
  annotationKind: AnnotationKind;
  annotationPreset: AnnotationPresetKind;
  terrainBrushMode: TerrainBrushMode;
  terrainBrushBiome: BiomeId;
  terrainBrushRadius: number;
  /** Brush falloff sharpness in [0, 1]: 0 = soft Gaussian dome, 1 = crisp sharp plateau. */
  terrainBrushSharpness: number;
  terrainBrushJagged: boolean;
  terrainBrushJaggedStrength: number;
  riverBrushWidth: number;
  realmBrushTargetId: string | null;
  realmBrushRadius: number;
  realmToolMode: RealmToolMode;
  territoryEditTarget: TerritoryEditTarget;
  provinceBrushTargetId: string | null;
  provinceParentRealmId: string | null;
  wandTolerance: number;
  realmSubtractOthers: boolean;
  touchDrawLocked: boolean;
}

export interface AiAutoChunkLogEntry {
  id: string;
  stepIndex: number;
  totalSteps: number;
  chunkLabel: string;
  isMacro: boolean;
  isRoadPass?: boolean;
  realmsAdded: number;
  realmsUpdated: number;
  provincesAdded?: number;
  provincesUpdated?: number;
  settlementsAdded: number;
  routesAdded: number;
  warnings: string[];
  timestamp: string;
}

export interface AiAutoExtractionState {
  running: boolean;
  mode: AiAutoExtractionMode;
  progress: AiAutoExtractionProgress | null;
  summary: RunAutoAiMapExtractionSummary | null;
  knownPlaces: string[];
  worldbookName: string | null;
}

export interface AiGeographyExtractionState {
  running: boolean;
  statusMessage: string | null;
  lastResult: {
    modifiedCells: number;
    riversAdded: number;
    lakesAdded: number;
    warnings: string[];
  } | null;
  lastError: string | null;
}

export type CityBlueprintModalMode =
  | 'create-child'
  | 'reshape-current'
  | 'reshape-child';

export interface CityBlueprintModalState {
  open: boolean;
  targetSettlementId: string | null;
  targetChildNodeId?: string | null;
  mode: CityBlueprintModalMode;
}

export interface StudioRuntimeConfig {
  mode: AppMode;
  controls: EmbedControlsMode;
  parentOrigin?: string;
  locale: 'zh-CN' | 'en-US';
  initialFocus?: string;
  initialSnapshot?: string;
  /** Only in an explicitly temporary editor frame. Do not read or write personal drafts. */
  temporary?: boolean;
  explicitSeedProvided: boolean;
}
