/**
 * World Map Studio — World Canvas Renderer — Hypsometric/Bathymetry Palettes, Derived Terrain Cache & Paper Texture
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  BathymetryZone,
  RenderedBiomeCell,
  RenderScene,
  ThemeTokens,
  Vec2,
} from '../../schema';
import { normalizedElevationToMeters } from '../../engine/world/contoursAndBathymetry';
import { clamp, CONTOUR_BANDS } from './shared';

/** Source maps need visible ice fields, forests and drylands beneath the
 * political colour wash. Keep this consistent in the canvas and SVG export. */
export function sourceBiomeColor(scene: RenderScene, theme: ThemeTokens, id: RenderedBiomeCell['biome']) {
  if (scene.reconstructed && theme.id === 'parchment-fantasy') {
    if (id === 'snow') return '#f1faff';
    if (id === 'tropical_forest') return '#80ab70';
    if (id === 'temperate_forest') return '#abc18e';
    if (id === 'desert') return '#f4ce88';
  }
  return theme.biomes[id] ?? theme.land.base;
}

export interface BiomeBoundaryEdge {
  readonly a: Vec2;
  readonly b: Vec2;
  readonly cellIdxA: number;
  readonly cellIdxB: number;
  readonly isSnowEdge: boolean;
}

interface DerivedTerrainCache {
  /** Signed NW (315°) hillshade value per cell index in [-1, 1]; >0 sunlit, <0 shaded. */
  hillshade: Float32Array;
  /** Topographic contour line segments along Voronoi edges separating elevation bands. */
  contourSegments: Array<[Vec2, Vec2]>;
  /** Shared Voronoi edges separating adjacent land cells of contrasting biomes for soft feathering. */
  biomeBoundaryEdges: BiomeBoundaryEdge[];
  /** Average Voronoi cell spacing in world units. */
  avgCellSpacing: number;
}

const derivedTerrainWeakCache = new WeakMap<RenderScene, DerivedTerrainCache>();

const HYPSOMETRIC_BAND_THRESHOLDS = [0.08, 0.18, 0.3, 0.44, 0.58, 0.72, 0.86] as const;

const HYPSOMETRIC_PALETTES: Record<ThemeTokens['id'], readonly string[]> = {
  'modern-atlas': [
    '#7bb87a',
    '#9ecc84',
    '#cad98b',
    '#e5cf86',
    '#d8ae6e',
    '#b98356',
    '#9b8373',
    '#eef4f8',
  ],
  'parchment-fantasy': [
    '#9ab58a',
    '#b6c794',
    '#d7d699',
    '#e5c988',
    '#d2a871',
    '#b4825b',
    '#a89684',
    '#f4f0e6',
  ],
  'dark-tactical': [
    '#1e453b',
    '#275743',
    '#3d6644',
    '#5c663e',
    '#6e5739',
    '#6b473a',
    '#646b7a',
    '#9fb4c8',
  ],
  'tracing-overlay': [
    '#34a867',
    '#66c27a',
    '#c8cc5c',
    '#e4a83b',
    '#dc7830',
    '#b8452a',
    '#7c2d52',
    '#f3e8ff',
  ],
};

/**
 * Classifies a land cell's normalized elevation above `seaLevel` into one of 8 classic
 * cartographic hypsometric elevation bands (`0` lowland green -> `7` alpine snow peak).
 */
export function resolveHypsometricBandIndex(
  elevation: number,
  seaLevel: number,
): number {
  const range = Math.max(0.15, 1 - seaLevel);
  const rel = clamp((elevation - seaLevel) / range, 0, 1);
  for (let i = 0; i < HYPSOMETRIC_BAND_THRESHOLDS.length; i += 1) {
    if (rel < HYPSOMETRIC_BAND_THRESHOLDS[i]) return i;
  }
  return HYPSOMETRIC_BAND_THRESHOLDS.length;
}

/**
 * Returns the 8-band hypsometric land elevation palette harmonized for the active theme.
 */
export function getHypsometricLandPalette(theme: ThemeTokens): readonly string[] {
  return HYPSOMETRIC_PALETTES[theme.id] ?? HYPSOMETRIC_PALETTES['modern-atlas'];
}

/**
 * Resolves the hypsometric elevation tint color for a land cell.
 */
export function resolveHypsometricLandColor(
  elevation: number,
  seaLevel: number,
  theme: ThemeTokens,
): string {
  const palette = getHypsometricLandPalette(theme);
  const band = resolveHypsometricBandIndex(elevation, seaLevel);
  return palette[band] ?? palette[0];
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.charCodeAt(0) === 35 ? hex.slice(1) : hex;
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return [Number.isFinite(r) ? r : 128, Number.isFinite(g) ? g : 128, Number.isFinite(b) ? b : 128];
  }
  const num = parseInt(clean.slice(0, 6), 16);
  if (!Number.isFinite(num)) return [128, 128, 128];
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function rgbToHex(r: number, g: number, b: number): string {
  const rr = Math.max(0, Math.min(255, Math.round(r)));
  const gg = Math.max(0, Math.min(255, Math.round(g)));
  const bb = Math.max(0, Math.min(255, Math.round(b)));
  return `#${((1 << 24) | (rr << 16) | (gg << 8) | bb).toString(16).slice(1)}`;
}

/**
 * Pure linear RGB blend between two CSS hex colors (`weight = 0` -> `baseHex`, `weight = 1` -> `tintHex`).
 */
export function blendHexColors(baseHex: string, tintHex: string, weight: number): string {
  const w = clamp(weight, 0, 1);
  if (w <= 1e-4) return baseHex;
  if (w >= 1 - 1e-4) return tintHex;
  const [r0, g0, b0] = parseHexRgb(baseHex);
  const [r1, g1, b1] = parseHexRgb(tintHex);
  return rgbToHex(r0 + (r1 - r0) * w, g0 + (g1 - g0) * w, b0 + (b1 - b0) * w);
}

const CONTINUOUS_HYPSO_STOPS: Record<
  ThemeTokens['id'],
  ReadonlyArray<readonly [number, readonly [number, number, number]]>
> = {
  'parchment-fantasy': [
    [0.0, [166, 189, 138]],   // coastal warm verdant lowland
    [0.14, [198, 206, 149]],  // river terrace pale olive
    [0.3, [224, 206, 146]],   // rolling hills warm ochre
    [0.48, [212, 174, 118]],  // foothills warm amber
    [0.68, [176, 134, 96]],   // alpine rocky umber
    [0.84, [186, 174, 162]],  // sub-nival scree grey-umber
    [1.0, [246, 243, 235]],   // high snowline ivory-white
  ],
  'modern-atlas': [
    [0.0, [118, 184, 122]],   // lush lowland verdant green
    [0.14, [166, 206, 136]],  // terrace olive-green
    [0.3, [212, 214, 138]],   // upland warm chartreuse-ochre
    [0.48, [226, 192, 124]],  // foothill warm amber
    [0.66, [188, 134, 88]],   // alpine rocky umber
    [0.84, [168, 156, 148]],  // granite ridge grey
    [1.0, [242, 247, 250]],   // high alpine snowline
  ],
  'dark-tactical': [
    [0.0, [32, 72, 62]],      // dark verdant lowland
    [0.16, [44, 88, 68]],     // terrace dark sage
    [0.34, [66, 98, 68]],     // olive upland
    [0.52, [96, 86, 60]],     // amber-umber foothills
    [0.7, [104, 78, 66]],     // rocky umber ridge
    [0.86, [112, 124, 142]],  // cold alpine slate
    [1.0, [168, 188, 208]],   // snowy summit highlight
  ],
  'tracing-overlay': [
    [0.0, [130, 198, 152]],
    [0.2, [196, 214, 144]],
    [0.45, [228, 188, 116]],
    [0.7, [196, 128, 92]],
    [1.0, [246, 244, 248]],
  ],
};

/**
 * Smooth continuous hypsometric RGB elevation color resolver (lowland warm verdant ->
 * terrace olive-ochre -> foothill warm amber -> alpine rocky umber -> high-altitude snowline).
 */
export function resolveContinuousHypsometricColor(
  elevation: number,
  seaLevel: number,
  theme: ThemeTokens,
): string {
  const stops = CONTINUOUS_HYPSO_STOPS[theme.id] ?? CONTINUOUS_HYPSO_STOPS['parchment-fantasy'];
  const range = Math.max(0.15, 1 - seaLevel);
  const rel = clamp((elevation - seaLevel) / range, 0, 1);

  for (let i = 0; i < stops.length - 1; i += 1) {
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    if (rel <= t1 || i === stops.length - 2) {
      const span = Math.max(1e-6, t1 - t0);
      const u = clamp((rel - t0) / span, 0, 1);
      return rgbToHex(
        c0[0] + (c1[0] - c0[0]) * u,
        c0[1] + (c1[1] - c0[1]) * u,
        c0[2] + (c1[2] - c0[2]) * u,
      );
    }
  }
  const last = stops[stops.length - 1][1];
  return rgbToHex(last[0], last[1], last[2]);
}

/**
 * Shared pure elevation-band contour color resolver used identically by Canvas 2D and SVG.
 * Provides instant "1-second high-vs-low" visual legibility across all 4 themes & backdrops:
 *   - <= 300m  : vivid emerald lowland green
 *   - <= 750m  : warm amber foothill gold
 *   - <= 1600m : rich burnt ochre / highland orange
 *   - <= 2700m : deep terracotta crimson-brown
 *   - > 2700m  : alpine plum-brown / snow-ridge high-contrast
 */
export function resolveElevationContourColor(
  elevationMeters: number,
  isDark: boolean,
): string {
  const m = Number.isFinite(elevationMeters) ? elevationMeters : 0;
  if (m <= 300) return isDark ? '#4ade80' : '#2d8a56';
  if (m <= 750) return isDark ? '#fbbf24' : '#c98818';
  if (m <= 1600) return isDark ? '#fb923c' : '#c9581a';
  if (m <= 2700) return isDark ? '#f87171' : '#8e2a1b';
  return isDark ? '#f0abfc' : '#5a1e46';
}

/**
 * Shared pure ocean isobath contour color resolver (graduated shallow-to-trench marine blues)
 * used identically by Canvas 2D and SVG.
 */
export function resolveBathymetryContourColor(
  depthMeters: number,
  isDark: boolean,
): string {
  const d = Number.isFinite(depthMeters) ? Math.abs(depthMeters) : 0;
  if (d <= 400) return isDark ? '#7dd3fc' : '#38bdf8';
  if (d <= 1200) return isDark ? '#38bdf8' : '#0284c7';
  if (d <= 2400) return isDark ? '#60a5fa' : '#1d4ed8';
  return isDark ? '#818cf8' : '#1e3a8a';
}

/**
 * Classifies a marine cell into one of the 5 canonical bathymetric depth zones.
 * Prefers engine-computed `cell.bathymetryZone` and falls back to normalized depth calculation.
 */
export function resolveCellBathymetryZone(
  cell: RenderedBiomeCell,
  seaLevel: number,
): BathymetryZone {
  if (cell.bathymetryZone) {
    return cell.bathymetryZone;
  }
  const depth =
    cell.waterDepthNormalized !== undefined && Number.isFinite(cell.waterDepthNormalized)
      ? clamp(cell.waterDepthNormalized, 0, 1)
      : clamp((seaLevel - cell.elevation) / Math.max(seaLevel, 0.05), 0, 1);
  if (depth < 0.14) return 'shoal';
  if (depth < 0.34) return 'shelf';
  if (depth < 0.58) return 'slope';
  if (depth < 0.82) return 'basin';
  return 'trench';
}

/**
 * Returns the 5-step bathymetric ocean palette for either:
 *   - `'surface'`: elegant low-saturation marine depth steps that recede behind land & realms
 *   - `'bathymetry'`: vivid high-distinction seabed depth bands (shoal emerald-aqua -> trench midnight)
 *   - `'hypsometric'`: rich classic physical-atlas deep-to-shallow ocean blues
 * Shared between Canvas 2D renderer and Headless 10-layer SVG exporter.
 */
export function getBathymetryZonePalette(
  theme: ThemeTokens,
  mode: 'surface' | 'bathymetry' | 'hypsometric' = 'surface',
): Record<BathymetryZone, string> {
  if (mode === 'bathymetry') {
    return {
      shoal: '#2dd4bf',
      shelf: '#0ea5e9',
      slope: '#1d5fa7',
      basin: '#142d6b',
      trench: '#071130',
    };
  }

  if (mode === 'hypsometric') {
    if (theme.isDark) {
      return {
        shoal: '#1c5382',
        shelf: '#143f69',
        slope: '#0e2d50',
        basin: '#091f3b',
        trench: '#051226',
      };
    }
    return {
      shoal: '#9bd4eb',
      shelf: '#65b0d8',
      slope: '#3b87bd',
      basin: '#236197',
      trench: '#13416e',
    };
  }

  switch (theme.id) {
    case 'modern-atlas':
      return {
        shoal: '#93c8e2',
        shelf: '#69a7cd',
        slope: '#4686b4',
        basin: '#2d6694',
        trench: '#1c4a73',
      };
    case 'dark-tactical':
      return {
        shoal: '#173558',
        shelf: '#102744',
        slope: '#0b1d36',
        basin: '#081426',
        trench: '#050b16',
      };
    case 'tracing-overlay':
      return {
        shoal: '#f6f9fc',
        shelf: '#eef4f8',
        slope: '#e5edf3',
        basin: '#dce6ef',
        trench: '#d2dee9',
      };
    default:
      // parchment-fantasy: vintage muted sea-glass bathymetry
      return {
        shoal: '#cfe1df',
        shelf: '#bccfd1',
        slope: '#a6bec5',
        basin: '#93aeb8',
        trench: '#829da9',
      };
  }
}

function getCellById(
  scene: RenderScene,
  cellId: number,
  fallbackMap: Map<number, RenderedBiomeCell> | null,
): RenderedBiomeCell | undefined {
  const direct = scene.cells[cellId];
  if (direct && direct.cellId === cellId) {
    return direct;
  }
  return fallbackMap?.get(cellId);
}

function findSharedVoronoiEdge(
  polyA: readonly Vec2[],
  polyB: readonly Vec2[],
): [Vec2, Vec2] | null {
  let p0: Vec2 | null = null;
  let p1: Vec2 | null = null;
  const eps = 0.75;

  for (let i = 0; i < polyA.length; i += 1) {
    const a = polyA[i];
    let matched = false;
    for (let j = 0; j < polyB.length; j += 1) {
      const b = polyB[j];
      if (Math.abs(a[0] - b[0]) <= eps && Math.abs(a[1] - b[1]) <= eps) {
        matched = true;
        break;
      }
    }
    if (!matched) continue;

    if (!p0) {
      p0 = a;
    } else if (Math.abs(a[0] - p0[0]) > eps || Math.abs(a[1] - p0[1]) > eps) {
      p1 = a;
      break;
    }
  }

  return p0 && p1 ? [p0, p1] : null;
}

function getElevationBand(elevation: number, seaLevel: number): number {
  const range = Math.max(0.15, 1 - seaLevel);
  const rel = clamp((elevation - seaLevel) / range, 0, 1);
  let band = 0;
  for (let i = 0; i < CONTOUR_BANDS.length; i += 1) {
    if (rel >= CONTOUR_BANDS[i]) {
      band = i + 1;
    } else {
      break;
    }
  }
  return band;
}

/**
 * Computes and caches per-cell Northwest (315°) Voronoi relief hillshade,
 * Voronoi elevation contour segments, and cross-biome boundary edges once per immutable `RenderScene`.
 */
export function getDerivedTerrainCache(scene: RenderScene): DerivedTerrainCache {
  const cached = derivedTerrainWeakCache.get(scene);
  if (cached) return cached;

  const cellCount = scene.cells.length;
  const hillshade = new Float32Array(cellCount);
  const contourSegments: Array<[Vec2, Vec2]> = [];
  const biomeBoundaryEdges: BiomeBoundaryEdge[] = [];

  if (cellCount === 0) {
    const empty: DerivedTerrainCache = {
      hillshade,
      contourSegments,
      biomeBoundaryEdges,
      avgCellSpacing: 24,
    };
    derivedTerrainWeakCache.set(scene, empty);
    return empty;
  }

  // Build fallback map only if cells are not densely indexed by cellId
  let fallbackMap: Map<number, RenderedBiomeCell> | null = null;
  let fallbackIndexMap: Map<number, number> | null = null;
  for (let i = 0; i < cellCount; i += 1) {
    if (scene.cells[i].cellId !== i) {
      fallbackMap = new Map();
      fallbackIndexMap = new Map();
      for (let k = 0; k < cellCount; k += 1) {
        fallbackMap.set(scene.cells[k].cellId, scene.cells[k]);
        fallbackIndexMap.set(scene.cells[k].cellId, k);
      }
      break;
    }
  }

  const avgSpacing = Math.sqrt(
    (Math.max(1, scene.width) * Math.max(1, scene.height)) / Math.max(1, cellCount),
  );
  const slopeGain = avgSpacing * 3.35;
  const sea = scene.seaLevel;
  const elevRange = Math.max(0.15, 1 - sea);
  const bands = new Int8Array(cellCount).fill(-1);

  for (let i = 0; i < cellCount; i += 1) {
    const cell = scene.cells[i];
    if (cell.isLand && !cell.isLake) {
      bands[i] = getElevationBand(cell.elevation, sea);
    }
  }

  const neighborsTable = scene.mesh?.cellNeighbors ?? [];
  const indexOfCell = (id: number) => fallbackIndexMap ? (fallbackIndexMap.get(id) ?? -1) : id;
  // Smooth heights before differentiation. Exclude open water from the
  // stencil so a straight beach does not cast a mountain shadow inland.
  let smooth = Float64Array.from(scene.cells, c => c.elevation);
  for (let pass = 0; pass < 2; pass++) {
    const next = smooth.slice();
    for (let i = 0; i < cellCount; i++) {
      const cell = scene.cells[i];
      if (!cell.isLand || cell.isLake) continue;
      let sum = 0, count = 0;
      for (const id of neighborsTable[cell.cellId] ?? []) {
        const j = indexOfCell(id);
        if (scene.cells[j]?.isLand && !scene.cells[j].isLake) {
          sum += smooth[j];
          count++;
        }
      }
      if (count) next[i] = smooth[i] * 0.56 + 0.44 * sum / count;
    }
    smooth = next;
  }

  for (let i = 0; i < cellCount; i += 1) {
    const cell = scene.cells[i];
    if (!cell.isLand || cell.isLake || cell.polygon.length < 3) continue;

    const cid = cell.cellId;
    const nbs = neighborsTable[cid];
    if (!nbs || nbs.length === 0) continue;

    let gx = 0;
    let gy = 0;
    let nbCount = 0;
    const [cx, cy] = cell.center;

    for (let j = 0; j < nbs.length; j += 1) {
      const nbId = nbs[j];
      const nbCell = getCellById(scene, nbId, fallbackMap);
      if (!nbCell) continue;

      const dx = nbCell.center[0] - cx;
      const dy = nbCell.center[1] - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 > 1e-4 && nbCell.isLand && !nbCell.isLake) {
        const dz = smooth[indexOfCell(nbId)] - smooth[i];
        gx += (dz * dx) / d2;
        gy += (dz * dy) / d2;
        nbCount += 1;
      }

      // Extract shared Voronoi edges once per adjacent land pair for legacy contours & biome feathering
      if (cid < nbId && nbCell.isLand && !nbCell.isLake && nbCell.polygon.length >= 3) {
        const nbIdx = fallbackIndexMap ? (fallbackIndexMap.get(nbId) ?? -1) : nbId;
        const nbBand =
          nbIdx >= 0 && nbIdx < bands.length
            ? bands[nbIdx]
            : getElevationBand(nbCell.elevation, sea);
        const crossesBand = bands[i] !== nbBand;
        const crossesBiome = cell.biome !== nbCell.biome && nbIdx >= 0;

        if (crossesBand || crossesBiome) {
          const edge = findSharedVoronoiEdge(cell.polygon, nbCell.polygon);
          if (edge) {
            if (crossesBand) {
              contourSegments.push(edge);
            }
            if (crossesBiome) {
              biomeBoundaryEdges.push({
                a: edge[0],
                b: edge[1],
                cellIdxA: i,
                cellIdxB: nbIdx,
                isSnowEdge: cell.biome === 'snow' || nbCell.biome === 'snow',
              });
            }
          }
        }
      }
    }

    if (nbCount > 0) {
      const sx = (gx / nbCount) * slopeGain;
      const sy = (gy / nbCount) * slopeGain;
      // Northwest light (315° azimuth): slopes rising toward SE face NW sun -> sunlit (>0)
      const dot = (sx + sy) * Math.SQRT1_2;
      const rel = clamp((cell.elevation - sea) / elevRange, 0, 1);
      const meters = normalizedElevationToMeters(cell.elevation, sea);
      const altitude = clamp((meters - 850) / 600, 0, 1);
      const slope = clamp((Math.hypot(sx, sy) - 0.045) / 0.11, 0, 1);
      const weight = altitude * slope;
      hillshade[i] = clamp(dot * (0.8 + Math.sqrt(rel)), -1, 1) * weight * weight * (3 - 2 * weight);
    }
  }

  const result: DerivedTerrainCache = {
    hillshade,
    contourSegments,
    biomeBoundaryEdges,
    avgCellSpacing: avgSpacing,
  };
  derivedTerrainWeakCache.set(scene, result);
  return result;
}

/**
 * Headless helper returning elevation contour segments derived from Voronoi neighbor elevation bands.
 * Shared between Canvas 2D renderer and Headless SVG exporter.
 */
export function extractContourSegments(scene: RenderScene): readonly [Vec2, Vec2][] {
  return getDerivedTerrainCache(scene).contourSegments;
}

export function createProceduralPaperCanvas(theme: ThemeTokens): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const size = 256;
  const tile = document.createElement('canvas');
  tile.width = size;
  tile.height = size;
  const tctx = tile.getContext('2d');
  if (!tctx) return null;

  // Deterministic LCG PRNG so tileable paper fiber & foxing patina renders identically every run (cached once = 60fps!)
  let state = theme.isDark ? 0x3b2a9d17 : 0x19a76e5b;
  const nextRand = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };

  if (theme.id === 'parchment-fantasy') {
    // 1. Soft watercolor rag-paper mottling blobs (seamless wrap across edges!)
    for (let i = 0; i < 42; i += 1) {
      const cx = nextRand() * size;
      const cy = nextRand() * size;
      const r = 18 + nextRand() * 38;
      const warm = nextRand() > 0.45;
      tctx.fillStyle = warm
        ? `rgba(146, 108, 62, ${(0.018 + nextRand() * 0.025).toFixed(4)})`
        : `rgba(255, 249, 232, ${(0.022 + nextRand() * 0.028).toFixed(4)})`;
      for (const ox of [-size, 0, size]) {
        for (const oy of [-size, 0, size]) {
          if (cx + ox + r < 0 || cx + ox - r > size || cy + oy + r < 0 || cy + oy - r > size) continue;
          tctx.beginPath();
          tctx.arc(cx + ox, cy + oy, r, 0, Math.PI * 2);
          tctx.fill();
        }
      }
    }

    // 2. Subtle fine tactile grain speckles
    for (let y = 0; y < size; y += 2) {
      for (let x = 0; x < size; x += 2) {
        const r = nextRand();
        if (r > 0.72) {
          tctx.fillStyle = 'rgba(104, 74, 40, 0.065)';
          tctx.fillRect(x, y, 2, 2);
        } else if (r < 0.2) {
          tctx.fillStyle = 'rgba(255, 248, 230, 0.075)';
          tctx.fillRect(x, y, 2, 2);
        }
      }
    }

    // 3. Organic curved cotton/linen paper fibers
    tctx.lineCap = 'round';
    for (let i = 0; i < 160; i += 1) {
      const x0 = nextRand() * size;
      const y0 = nextRand() * size;
      const ang = nextRand() * Math.PI * 2;
      const len = 6 + nextRand() * 14;
      const bend = (nextRand() - 0.5) * 4;
      const x1 = x0 + Math.cos(ang) * len;
      const y1 = y0 + Math.sin(ang) * len;
      const mx = (x0 + x1) * 0.5 - Math.sin(ang) * bend;
      const my = (y0 + y1) * 0.5 + Math.cos(ang) * bend;
      tctx.strokeStyle =
        nextRand() > 0.35 ? 'rgba(116, 82, 46, 0.055)' : 'rgba(255, 248, 228, 0.08)';
      tctx.lineWidth = 0.65 + nextRand() * 0.45;
      tctx.beginPath();
      tctx.moveTo(x0, y0);
      tctx.quadraticCurveTo(mx, my, x1, y1);
      tctx.stroke();
    }

    // 4. Subtle laid-paper horizontal wires & faint vertical chain lines
    tctx.strokeStyle = 'rgba(118, 86, 48, 0.042)';
    tctx.lineWidth = 1;
    for (let y = 4; y < size; y += 6) {
      tctx.beginPath();
      tctx.moveTo(0, y + 0.5);
      tctx.lineTo(size, y + 0.5);
      tctx.stroke();
    }
    tctx.strokeStyle = 'rgba(108, 76, 42, 0.048)';
    for (let x = 32; x < size; x += 64) {
      tctx.beginPath();
      tctx.moveTo(x + 0.5, 0);
      tctx.lineTo(x + 0.5, size);
      tctx.stroke();
    }

    // 5. Delicate vintage foxing specks
    for (let i = 0; i < 28; i += 1) {
      const fx = nextRand() * size;
      const fy = nextRand() * size;
      const fr = 0.7 + nextRand() * 1.6;
      tctx.fillStyle = `rgba(118, 74, 38, ${(0.05 + nextRand() * 0.07).toFixed(4)})`;
      tctx.beginPath();
      tctx.arc(fx, fy, fr, 0, Math.PI * 2);
      tctx.fill();
    }
  } else if (theme.id === 'dark-tactical') {
    // Subtle dark copperplate etching grain & diagonal burin micro-scratches
    for (let y = 0; y < size; y += 2) {
      for (let x = 0; x < size; x += 2) {
        const r = nextRand();
        if (r > 0.74) {
          tctx.fillStyle = 'rgba(204, 174, 118, 0.038)';
          tctx.fillRect(x, y, 2, 2);
        } else if (r < 0.24) {
          tctx.fillStyle = 'rgba(0, 0, 0, 0.075)';
          tctx.fillRect(x, y, 2, 2);
        }
      }
    }
    tctx.strokeStyle = 'rgba(204, 174, 118, 0.035)';
    tctx.lineWidth = 0.75;
    for (let i = 0; i < 90; i += 1) {
      const x0 = nextRand() * size;
      const y0 = nextRand() * size;
      const len = 10 + nextRand() * 20;
      tctx.beginPath();
      tctx.moveTo(x0, y0);
      tctx.lineTo(x0 + len * 0.7, y0 + len * 0.7);
      tctx.stroke();
    }
  } else {
    for (let y = 0; y < size; y += 2) {
      for (let x = 0; x < size; x += 2) {
        const r = nextRand();
        if (r > 0.7) {
          tctx.fillStyle = theme.isDark
            ? 'rgba(255,255,255,0.045)'
            : 'rgba(110, 82, 48, 0.04)';
          tctx.fillRect(x, y, 2, 2);
        } else if (r < 0.2) {
          tctx.fillStyle = theme.isDark
            ? 'rgba(0,0,0,0.07)'
            : 'rgba(255, 250, 238, 0.05)';
          tctx.fillRect(x, y, 2, 2);
        }
      }
    }
  }

  return tile;
}
