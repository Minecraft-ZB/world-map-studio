/**
 * World Map Studio — Cartographic Feature Symbols, Settlements & Decorations
 *
 * Pure TypeScript, zero React dependencies.
 * Deterministic geometry helpers are shared between Canvas 2D and Headless SVG export.
 */

import { airportSymbol } from './airportSymbol';
import type {
  AnnotationEntity,
  BathymetryContourLevel,
  BBox,
  BoundaryAnchor,
  ElevationContourLevel,
  EntitySource,
  RenderedBiomeCell,
  RenderedFeatureSymbol,
  RenderedRealm,
  RenderedRiver,
  SettlementEntity,
  ThemeTokens,
  TransientOverlayPin,
  Vec2,
} from '../schema';
import {
  drawAirplaneGlyph,
  drawAirshipCompassGlyph,
  resolveAirLaneVisualStyle,
} from './drawRoutes';
import {
  formatScaleNumber,
  getZoomLodTier,
  type ScaleBarMetrics,
  type ZoomLodTier,
} from './viewport';

export interface DrawFeatureSymbolsOptions {
  /** Active zoom LOD tier: `'world'` hides minor terrain clutter (hills/dunes/marsh/dense trees). */
  lodTier?: ZoomLodTier;
  /** Optional visible world bounding box [minX, minY, maxX, maxY] for frustum culling. */
  visibleWorldBounds?: BBox;
}

export interface RiverLabelPlacement {
  riverId: string;
  name: string;
  /** World-space anchor shifted gently above the mid-river channel. */
  position: Vec2;
  /** Local river tangent angle in radians, normalized to [-PI/2, PI/2] (never upside-down). */
  angleRad: number;
  /** Local river tangent angle in degrees for SVG rotate(). */
  angleDeg: number;
  /** Base logical font size before zoom scaling. */
  fontSize: number;
  flow: number;
  length: number;
}

export interface DrawRiverLabelsOptions {
  maxCount?: number;
  minWorldLength?: number;
  /** When true, ignores zoom LOD gating (useful for full-map exports). */
  ignoreZoomLod?: boolean;
  visibleWorldBounds?: BBox;
}

export interface FarmlandFurrowSet {
  wheatLines: Array<[Vec2, Vec2]>;
  cropLines: Array<[Vec2, Vec2]>;
}

export interface PlacedContourLabel {
  position: Vec2;
  /** Upright angle in radians strictly normalized into (-PI/2, PI/2]. */
  angleRad: number;
  /** Upright angle in degrees strictly normalized into (-90, +90]. */
  angleDeg: number;
  text: string;
  isIndex: boolean;
  isBathymetry: boolean;
  elevationMeters: number;
}

export interface SelectContourLabelsOptions {
  viewportScale?: number;
  visibleWorldBounds?: BBox;
  maxLabels?: number;
}

const FARMLAND_ANGLES = [-0.42, -0.14, 0.2, 0.52, 1.12] as const;

/**
 * Normalizes any tangent angle in radians into the strictly upright range (-PI/2, PI/2]
 * (`(-90°, +90°]`) so inline topographic elevation labels are never rendered upside-down.
 */
export function normalizeContourAngleRad(angleRad: number): number {
  let a = Number.isFinite(angleRad) ? angleRad : 0;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a <= -Math.PI) a += Math.PI * 2;
  if (a > Math.PI * 0.5) {
    a -= Math.PI;
  } else if (a <= -Math.PI * 0.5) {
    a += Math.PI;
  }
  return a;
}

/**
 * Clips parallel plowed-field furrow lines analytically inside a Voronoi farmland cell polygon.
 * 100% pure deterministic geometry shared between Canvas 2D and Headless SVG export.
 */
export function computeFarmlandCellFurrows(
  polygon: readonly Vec2[],
  cellId: number,
  spacing = 4.6,
): Array<[Vec2, Vec2]> {
  const n = polygon.length;
  if (n < 3) return [];

  let cx = 0;
  let cy = 0;
  for (let i = 0; i < n; i += 1) {
    cx += polygon[i][0];
    cy += polygon[i][1];
  }
  cx /= n;
  cy /= n;

  let maxR2 = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = polygon[i][0] - cx;
    const dy = polygon[i][1] - cy;
    const d2 = dx * dx + dy * dy;
    if (d2 > maxR2) maxR2 = d2;
  }
  const radius = Math.sqrt(maxR2);
  if (radius < 3.5) return [];

  const h = Math.imul((cellId | 0) + 17, 2654435761) >>> 0;
  const angle = FARMLAND_ANGLES[h % FARMLAND_ANGLES.length] + (((h >>> 8) % 11) - 5) * 0.015;
  const ux = Math.cos(angle);
  const uy = Math.sin(angle);
  const nx = -uy;
  const ny = ux;

  const step = Math.max(2.6, spacing);
  const inset = 1.15;
  const segments: Array<[Vec2, Vec2]> = [];
  const crossings: number[] = [];

  for (let off = -radius + step * 0.5; off < radius; off += step) {
    const ox = cx + nx * off;
    const oy = cy + ny * off;
    crossings.length = 0;

    for (let i = 0; i < n; i += 1) {
      const a = polygon[i];
      const b = polygon[(i + 1) % n];
      const dA = (a[0] - ox) * nx + (a[1] - oy) * ny;
      const dB = (b[0] - ox) * nx + (b[1] - oy) * ny;
      if ((dA <= 0 && dB > 0) || (dB <= 0 && dA > 0)) {
        const t = dA / (dA - dB);
        const px = a[0] + (b[0] - a[0]) * t;
        const py = a[1] + (b[1] - a[1]) * t;
        crossings.push((px - ox) * ux + (py - oy) * uy);
      }
    }

    if (crossings.length < 2) continue;
    crossings.sort((a, b) => a - b);

    for (let k = 0; k + 1 < crossings.length; k += 2) {
      const s0 = crossings[k] + inset;
      const s1 = crossings[k + 1] - inset;
      if (s1 - s0 < 2.8) continue;
      segments.push([
        [ox + ux * s0, oy + uy * s0],
        [ox + ux * s1, oy + uy * s1],
      ]);
    }
  }

  return segments;
}

/**
 * Collects warm wheat-gold and soft-green crop furrow line batches across all `'farmland'` biome cells.
 */
export function collectFarmlandFurrows(
  cells: readonly RenderedBiomeCell[],
  clipBounds?: BBox,
  pad = 48,
): FarmlandFurrowSet {
  const wheatLines: Array<[Vec2, Vec2]> = [];
  const cropLines: Array<[Vec2, Vec2]> = [];

  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i];
    if (!cell.isLand || cell.isLake || cell.biome !== 'farmland' || cell.polygon.length < 3) {
      continue;
    }
    if (
      clipBounds &&
      (cell.center[0] < clipBounds[0] - pad ||
        cell.center[0] > clipBounds[2] + pad ||
        cell.center[1] < clipBounds[1] - pad ||
        cell.center[1] > clipBounds[3] + pad)
    ) {
      continue;
    }

    const lines = computeFarmlandCellFurrows(cell.polygon, cell.cellId, 4.7);
    const target = (cell.cellId & 3) === 0 ? cropLines : wheatLines;
    for (let j = 0; j < lines.length; j += 1) {
      target.push(lines[j]);
    }
  }

  return { wheatLines, cropLines };
}

/**
 * Selects collision-free, strictly upright `(-90°, +90°]` inline elevation and ocean bathymetry
 * contour labels shared between Canvas 2D and Headless SVG export.
 */
export function selectContourElevationLabels(
  elevationContours: readonly ElevationContourLevel[] | undefined,
  bathymetryContours: readonly BathymetryContourLevel[] | undefined,
  options: SelectContourLabelsOptions = {},
): PlacedContourLabel[] {
  const safeScale =
    options.viewportScale !== undefined &&
    Number.isFinite(options.viewportScale) &&
    options.viewportScale > 0
      ? options.viewportScale
      : 1;
  const bounds = options.visibleWorldBounds;
  const maxLabels = Math.max(1, options.maxLabels ?? 44);
  const pad = 42 / Math.max(0.5, safeScale);

  interface Candidate {
    position: Vec2;
    angleRad: number;
    text: string;
    isIndex: boolean;
    isBathymetry: boolean;
    elevationMeters: number;
    priority: number;
  }

  const candidates: Candidate[] = [];

  if (elevationContours && elevationContours.length > 0) {
    for (let i = 0; i < elevationContours.length; i += 1) {
      const level = elevationContours[i];
      if (!level.labelAnchors || level.labelAnchors.length === 0) continue;
      for (let j = 0; j < level.labelAnchors.length; j += 1) {
        const anchor = level.labelAnchors[j];
        const text = anchor.text?.trim() || `${Math.round(level.elevationMeters)}m`;
        if (!text) continue;
        if (
          bounds &&
          (anchor.position[0] < bounds[0] - pad ||
            anchor.position[0] > bounds[2] + pad ||
            anchor.position[1] < bounds[1] - pad ||
            anchor.position[1] > bounds[3] + pad)
        ) {
          continue;
        }
        candidates.push({
          position: anchor.position,
          angleRad: normalizeContourAngleRad(anchor.angle),
          text,
          isIndex: level.isIndex,
          isBathymetry: false,
          elevationMeters: level.elevationMeters,
          priority: (level.isIndex ? 100 : 40) + Math.min(35, level.elevationMeters / 120),
        });
      }
    }
  }

  if (bathymetryContours && bathymetryContours.length > 0) {
    for (let c = 0; c < bathymetryContours.length; c += 1) {
      const level = bathymetryContours[c];
      if (!level.segments.length || !(level.depthMeters > 0)) continue;
      const isMajor = c % 2 === 0 || level.depthMeters >= 2000;
      if (!isMajor) continue;

      let bestSegLen = 0;
      let bestPos: Vec2 | null = null;
      let bestAngle = 0;
      for (let s = 0; s < level.segments.length; s += 1) {
        const [a, b] = level.segments[s];
        const midX = (a[0] + b[0]) * 0.5;
        const midY = (a[1] + b[1]) * 0.5;
        if (
          bounds &&
          (midX < bounds[0] - pad ||
            midX > bounds[2] + pad ||
            midY < bounds[1] - pad ||
            midY > bounds[3] + pad)
        ) {
          continue;
        }
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len > bestSegLen) {
          bestSegLen = len;
          bestPos = [midX, midY];
          bestAngle = Math.atan2(b[1] - a[1], b[0] - a[0]);
        }
      }
      if (bestPos && bestSegLen >= 8) {
        candidates.push({
          position: bestPos,
          angleRad: normalizeContourAngleRad(bestAngle),
          text: `-${Math.round(level.depthMeters)}m`,
          isIndex: true,
          isBathymetry: true,
          elevationMeters: -Math.round(level.depthMeters),
          priority: 65 + Math.min(20, level.depthMeters / 400),
        });
      }
    }
  }

  if (candidates.length === 0) return [];

  candidates.sort(
    (a, b) =>
      b.priority - a.priority ||
      a.position[1] - b.position[1] ||
      a.position[0] - b.position[0],
  );

  // Enforce strict screen-proportional collision avoidance so labels never pile up
  const minSepWorld = Math.max(36, 72 / Math.pow(safeScale, 0.72));
  const minSepSq = minSepWorld * minSepWorld;
  const placedBoxes: Array<[number, number, number, number]> = [];
  const placedCenters: Vec2[] = [];
  const placed: PlacedContourLabel[] = [];

  for (let i = 0; i < candidates.length; i += 1) {
    if (placed.length >= maxLabels) break;
    const cand = candidates[i];
    const [cx, cy] = cand.position;

    let collides = false;
    for (let k = 0; k < placedCenters.length; k += 1) {
      const dx = cx - placedCenters[k][0];
      const dy = cy - placedCenters[k][1];
      if (dx * dx + dy * dy < minSepSq) {
        collides = true;
        break;
      }
    }
    if (collides) continue;

    const halfW = ((cand.text.length * 6.2 + 12) * 0.5) / Math.pow(safeScale, 0.7);
    const halfH = 9 / Math.pow(safeScale, 0.7);
    const box: [number, number, number, number] = [
      cx - halfW,
      cy - halfH,
      cx + halfW,
      cy + halfH,
    ];
    for (let k = 0; k < placedBoxes.length; k += 1) {
      const b = placedBoxes[k];
      if (!(box[2] <= b[0] || box[0] >= b[2] || box[3] <= b[1] || box[1] >= b[3])) {
        collides = true;
        break;
      }
    }
    if (collides) continue;

    placedCenters.push(cand.position);
    placedBoxes.push(box);
    placed.push({
      position: cand.position,
      angleRad: cand.angleRad,
      angleDeg: (cand.angleRad * 180) / Math.PI,
      text: cand.text,
      isIndex: cand.isIndex,
      isBathymetry: cand.isBathymetry,
      elevationMeters: cand.elevationMeters,
    });
  }

  return placed;
}

function darkenHex(hex: string, factor: number): string {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!m) return hex;
  const num = parseInt(m[1], 16);
  const r = Math.max(0, Math.min(255, Math.round(((num >> 16) & 255) * factor)));
  const g = Math.max(0, Math.min(255, Math.round(((num >> 8) & 255) * factor)));
  const b = Math.max(0, Math.min(255, Math.round((num & 255) * factor)));
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

/**
 * Shared realm palette color resolver used by Canvas, SVG export, and Runtime.
 * - `source === 'edited' | 'manual'` preserves user-customized `realm.color`.
 * - `source === 'generated'` (or omitted/uncustomized) automatically maps to
 *   `theme.realms.palette[index % len]` so switching themes harmonizes political colors.
 */
export function resolveRealmPaletteColor(
  realm: Pick<RenderedRealm, 'color'> & { source?: EntitySource },
  index: number,
  theme: ThemeTokens,
): string {
  const palette = theme.realms.palette;
  const paletteFallback =
    palette.length > 0
      ? palette[((index % palette.length) + palette.length) % palette.length]
      : realm.color || '#a84b3e';

  if (realm.source === 'edited' || realm.source === 'manual') {
    return realm.color && realm.color.trim() ? realm.color : paletteFallback;
  }
  return paletteFallback;
}

/**
 * Resolves the paired political border color for a realm.
 * Preserves explicit border colors on edited/manual realms and derives theme-harmonized
 * borders (luminous on dark tactical, richly inked on light atlas/parchment) for generated realms.
 */
export function resolveRealmBorderColor(
  realm: Pick<RenderedRealm, 'color' | 'borderColor'> & { source?: EntitySource },
  index: number,
  theme: ThemeTokens,
): string {
  if (realm.source === 'edited' || realm.source === 'manual') {
    if (realm.borderColor && realm.borderColor.trim()) return realm.borderColor;
    if (realm.color && realm.color.trim()) return realm.color;
  }
  const baseFill = resolveRealmPaletteColor(realm, index, theme);
  if (theme.isDark) {
    return baseFill;
  }
  return darkenHex(baseFill, theme.id === 'modern-atlas' ? 0.66 : 0.72);
}

function samplePointAtArcDistance(
  points: readonly Vec2[],
  cumLens: readonly number[],
  targetDist: number,
): Vec2 {
  const n = points.length;
  if (n === 0) return [0, 0];
  if (n === 1 || targetDist <= 0) return [points[0][0], points[0][1]];
  const total = cumLens[n - 1];
  if (targetDist >= total) return [points[n - 1][0], points[n - 1][1]];

  for (let i = 0; i < n - 1; i += 1) {
    const d0 = cumLens[i];
    const d1 = cumLens[i + 1];
    if (targetDist >= d0 && targetDist <= d1) {
      const seg = d1 - d0;
      const t = seg > 1e-6 ? (targetDist - d0) / seg : 0;
      return [
        points[i][0] + (points[i + 1][0] - points[i][0]) * t,
        points[i][1] + (points[i + 1][1] - points[i][1]) * t,
      ];
    }
  }
  return [points[n - 1][0], points[n - 1][1]];
}

/**
 * Picks up to `maxCount` (default 6) major high-flow rivers and computes
 * upright tangent angles & channel-offset anchors for italic waterway labels.
 * 100% headless & shared between Canvas 2D and SVG export.
 */
export function selectMajorRiverLabels(
  rivers: readonly RenderedRiver[],
  maxCount = 6,
  minWorldLength = 75,
): RiverLabelPlacement[] {
  if (!rivers.length || maxCount <= 0) return [];

  interface ScoredRiver {
    river: RenderedRiver;
    cumLens: number[];
    totalLen: number;
    score: number;
  }

  const scored: ScoredRiver[] = [];
  for (let i = 0; i < rivers.length; i += 1) {
    const river = rivers[i];
    const name = river.name?.trim();
    if (!name || river.points.length < 2) continue;

    const cumLens: number[] = [0];
    let totalLen = 0;
    for (let k = 1; k < river.points.length; k += 1) {
      totalLen += Math.hypot(
        river.points[k][0] - river.points[k - 1][0],
        river.points[k][1] - river.points[k - 1][1],
      );
      cumLens.push(totalLen);
    }
    if (totalLen < minWorldLength) continue;

    const flow = Number.isFinite(river.flow) && river.flow > 0 ? river.flow : 1;
    scored.push({
      river,
      cumLens,
      totalLen,
      score: flow * Math.sqrt(totalLen),
    });
  }

  scored.sort(
    (a, b) => b.score - a.score || a.river.id.localeCompare(b.river.id),
  );

  const placements: RiverLabelPlacement[] = [];
  const minSepSq = 86 * 86;

  for (let i = 0; i < scored.length; i += 1) {
    if (placements.length >= maxCount) break;
    const { river, cumLens, totalLen } = scored[i];
    const midDist = totalLen * 0.5;
    const chordHalf = Math.min(34, Math.max(12, totalLen * 0.14));

    const midPt = samplePointAtArcDistance(river.points, cumLens, midDist);
    const pBefore = samplePointAtArcDistance(
      river.points,
      cumLens,
      Math.max(0, midDist - chordHalf),
    );
    const pAfter = samplePointAtArcDistance(
      river.points,
      cumLens,
      Math.min(totalLen, midDist + chordHalf),
    );

    let angleRad = Math.atan2(pAfter[1] - pBefore[1], pAfter[0] - pBefore[0]);
    // Auto-correct upside-down text so glyphs always read left-to-right
    if (angleRad > Math.PI * 0.5) {
      angleRad -= Math.PI;
    } else if (angleRad < -Math.PI * 0.5) {
      angleRad += Math.PI;
    }

    const midIdx = Math.min(
      river.widths.length - 1,
      Math.max(0, Math.floor(river.widths.length * 0.5)),
    );
    const midWidth = river.widths[midIdx] ?? 2;
    const normalOffset = midWidth * 0.5 + 6.5;
    // Shift gently upward along the upright normal so text clears the river stroke
    const pos: Vec2 = [
      midPt[0] + Math.sin(angleRad) * normalOffset,
      midPt[1] - Math.cos(angleRad) * normalOffset,
    ];

    let tooClose = false;
    for (let p = 0; p < placements.length; p += 1) {
      const dx = pos[0] - placements[p].position[0];
      const dy = pos[1] - placements[p].position[1];
      if (dx * dx + dy * dy < minSepSq) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;

    const fontSize = Math.max(10.5, Math.min(13.5, 10.5 + Math.log10(Math.max(1, river.flow)) * 1.4));
    placements.push({
      riverId: river.id,
      name: river.name!.trim(),
      position: pos,
      angleRad,
      angleDeg: (angleRad * 180) / Math.PI,
      fontSize,
      flow: river.flow,
      length: totalLen,
    });
  }

  return placements;
}

/**
 * Draws italic major river names along mid-channel tangents with soft halos.
 * Shown only in `'region'` / `'detail'` zoom tiers (unless `ignoreZoomLod` is true).
 */
export function drawRiverLabels(
  ctx: CanvasRenderingContext2D,
  rivers: readonly RenderedRiver[],
  theme: ThemeTokens,
  viewportScale: number,
  options: DrawRiverLabelsOptions = {},
): void {
  if (!rivers.length) return;
  const safeScale = Number.isFinite(viewportScale) && viewportScale > 0 ? viewportScale : 1;
  const tier = getZoomLodTier(safeScale);
  if (!options.ignoreZoomLod && tier === 'world') {
    return;
  }

  const placements = selectMajorRiverLabels(
    rivers,
    options.maxCount ?? 6,
    options.minWorldLength ?? 75,
  );
  if (!placements.length) return;

  const bounds = options.visibleWorldBounds;
  const family =
    theme.id === 'modern-atlas'
      ? theme.typography.sansFamily
      : theme.typography.serifFamily;

  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.fillStyle = theme.typography.waterColor;
  ctx.strokeStyle = theme.typography.haloColor;

  for (let i = 0; i < placements.length; i += 1) {
    const p = placements[i];
    if (
      bounds &&
      (p.position[0] < bounds[0] - 120 ||
        p.position[0] > bounds[2] + 120 ||
        p.position[1] < bounds[1] - 80 ||
        p.position[1] > bounds[3] + 80)
    ) {
      continue;
    }

    const screenSize = Math.max(
      10,
      Math.min(16, p.fontSize * Math.pow(safeScale, 0.35)),
    );
    const worldFontSize = screenSize / safeScale;

    ctx.save();
    ctx.translate(p.position[0], p.position[1]);
    ctx.rotate(p.angleRad);
    ctx.font = `italic 500 ${worldFontSize}px ${family}`;
    ctx.globalAlpha = theme.isDark ? 0.88 : 0.84;
    ctx.lineWidth = (theme.typography.haloWidth * 0.92) / safeScale;
    ctx.strokeText(p.name, 0, 0);
    ctx.fillText(p.name, 0, 0);
    ctx.restore();
  }

  ctx.restore();
}

/**
 * Deterministic 32-bit FNV-1a hash normalized to [0, 1) for subtle hand-drawn variation.
 */
export function deterministicHashUnit(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

/**
 * Generates vertices for a regular star polygon (used for capital emblems & quest icons).
 */
export function buildStarPolygon(
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
  points = 5,
): Vec2[] {
  const verts: Vec2[] = [];
  const total = points * 2;
  for (let i = 0; i < total; i += 1) {
    const angle = -Math.PI * 0.5 + (i * Math.PI) / points;
    const r = i % 2 === 0 ? outerR : innerR;
    verts.push([cx + Math.cos(angle) * r, cy + Math.sin(angle) * r]);
  }
  return verts;
}

/**
 * Resolves the canonical visual badge kind for an AnnotationEntity, supporting
 * both schema AnnotationKind and optional style.icon/badge ('warning' | 'battle').
 */
export function resolveAnnotationBadgeKind(
  annotation: AnnotationEntity,
): 'pin' | 'label' | 'warning' | 'battle' | 'area' | 'note' | 'airport' {
  if (annotation.extensions?.['wms.planRef']?.kind==='airport') return 'airport';
  const iconHint = (
    annotation.style?.icon ??
    annotation.style?.badge ??
    ''
  ).toLowerCase();
  if (iconHint === 'warning' || iconHint === 'alert' || iconHint === 'danger') {
    return 'warning';
  }
  if (iconHint === 'battle' || iconHint === 'war' || iconHint === 'sword') {
    return 'battle';
  }
  if (annotation.kind === 'area') return 'area';
  if (annotation.kind === 'label') return 'label';
  if (annotation.kind === 'note') return 'note';
  return 'pin';
}

/**
 * Resolves the display color of a TransientOverlayPin from its explicit color or theme token.
 */
export function resolveOverlayPinColor(
  pin: TransientOverlayPin,
  theme: ThemeTokens,
): string {
  if (pin.color && pin.color.trim()) {
    return pin.color;
  }
  switch (pin.kind) {
    case 'party':
      return theme.overlays.partyColor;
    case 'army':
      return theme.overlays.armyColor;
    case 'quest':
      return theme.overlays.questColor;
    case 'alert':
      return theme.overlays.alertColor;
    default:
      return theme.overlays.hoverRing;
  }
}

/* -------------------------------------------------------------------------- */
/* Terrain Feature Symbols (Canvas 2D)                                        */
/* -------------------------------------------------------------------------- */

function drawMountainSymbol(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  variant: number,
  theme: ThemeTokens,
  isVolcano: boolean,
): void {
  const w = size * (1.28 + (variant % 2) * 0.14);
  const h = size * (0.95 + ((variant + 1) % 3) * 0.12);
  const peakX = x + (variant % 2 === 0 ? -0.06 : 0.06) * w;
  const peakY = y - h;
  const leftX = x - w * 0.56;
  const rightX = x + w * 0.58;
  const baseY = y + h * 0.18;

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // Subtle side shoulder peak for natural range silhouettes
  if (variant % 3 !== 2 && !isVolcano) {
    const shDir = variant % 2 === 0 ? 1 : -1;
    const shPeakX = x + shDir * w * 0.44;
    const shPeakY = y - h * 0.62;
    const shOuterX = x + shDir * w * 0.86;
    ctx.beginPath();
    ctx.moveTo(x + shDir * w * 0.08, baseY);
    ctx.lineTo(shPeakX, shPeakY);
    ctx.lineTo(shOuterX, baseY);
    ctx.closePath();
    ctx.fillStyle = theme.features.mountainFill;
    ctx.globalAlpha = 0.72;
    ctx.fill();
    ctx.globalAlpha = 0.85;
    ctx.strokeStyle = theme.features.mountainStroke;
    ctx.lineWidth = Math.max(0.75, size * 0.08);
    ctx.stroke();
  }

  // Main peak base silhouette
  ctx.beginPath();
  ctx.moveTo(leftX, baseY);
  if (isVolcano) {
    ctx.lineTo(peakX - w * 0.11, peakY + h * 0.12);
    ctx.lineTo(peakX + w * 0.11, peakY + h * 0.12);
  } else {
    ctx.lineTo(peakX, peakY);
  }
  ctx.lineTo(rightX, baseY);
  ctx.closePath();
  ctx.fillStyle = theme.features.mountainFill;
  ctx.globalAlpha = theme.isDark ? 0.78 : 0.85;
  ctx.fill();

  // Eastern shaded facet for cartographic relief volume
  ctx.beginPath();
  ctx.moveTo(peakX, isVolcano ? peakY + h * 0.12 : peakY);
  ctx.lineTo(peakX + w * 0.08, y - h * 0.32);
  ctx.lineTo(peakX - w * 0.04, baseY);
  ctx.lineTo(rightX, baseY);
  ctx.closePath();
  ctx.fillStyle = theme.features.mountainStroke;
  ctx.globalAlpha = theme.isDark ? 0.28 : 0.24;
  ctx.fill();

  // Snow cap on crisp mountain peaks
  if (!isVolcano && size >= 11) {
    ctx.beginPath();
    ctx.moveTo(peakX, peakY);
    ctx.lineTo(peakX - w * 0.19, peakY + h * 0.34);
    ctx.lineTo(peakX - w * 0.05, peakY + h * 0.28);
    ctx.lineTo(peakX + w * 0.05, peakY + h * 0.36);
    ctx.lineTo(peakX + w * 0.18, peakY + h * 0.32);
    ctx.closePath();
    ctx.fillStyle = theme.features.mountainSnow;
    ctx.globalAlpha = theme.isDark ? 0.52 : 0.84;
    ctx.fill();
  }

  // Volcano crater ember + subtle smoke plume
  if (isVolcano) {
    ctx.strokeStyle = theme.settlements.damagedColor;
    ctx.globalAlpha = 0.85;
    ctx.lineWidth = Math.max(1.1, size * 0.12);
    ctx.beginPath();
    ctx.moveTo(peakX - w * 0.09, peakY + h * 0.12);
    ctx.lineTo(peakX + w * 0.09, peakY + h * 0.12);
    ctx.stroke();

    ctx.strokeStyle = theme.features.mountainStroke;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = Math.max(0.8, size * 0.08);
    ctx.beginPath();
    ctx.moveTo(peakX, peakY + h * 0.05);
    ctx.quadraticCurveTo(
      peakX + w * 0.16,
      peakY - h * 0.25,
      peakX + w * 0.32,
      peakY - h * 0.18,
    );
    ctx.stroke();
  }

  // Hand-drawn ink ridge outline
  ctx.globalAlpha = 0.92;
  ctx.strokeStyle = theme.features.mountainStroke;
  ctx.lineWidth = Math.max(0.9, size * 0.095);
  ctx.beginPath();
  ctx.moveTo(leftX, baseY);
  if (isVolcano) {
    ctx.lineTo(peakX - w * 0.11, peakY + h * 0.12);
    ctx.moveTo(peakX + w * 0.11, peakY + h * 0.12);
  } else {
    ctx.lineTo(peakX, peakY);
  }
  ctx.lineTo(rightX, baseY);
  // Central ridge spur
  if (!isVolcano) {
    ctx.moveTo(peakX, peakY);
    ctx.quadraticCurveTo(
      peakX + w * 0.09,
      y - h * 0.34,
      peakX - w * 0.02,
      baseY * 0.99,
    );
  }
  ctx.stroke();
  ctx.restore();
}

function drawHillSymbol(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  variant: number,
  theme: ThemeTokens,
): void {
  const w = size * 1.1;
  const h = size * 0.42;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = theme.features.mountainStroke;
  ctx.lineWidth = Math.max(0.85, size * 0.085);
  ctx.globalAlpha = 0.7;

  ctx.beginPath();
  ctx.moveTo(x - w * 0.65, y + h * 0.25);
  ctx.quadraticCurveTo(x - w * 0.1, y - h * 1.05, x + w * 0.48, y + h * 0.25);
  ctx.stroke();

  if (variant % 2 === 0) {
    ctx.globalAlpha = 0.5;
    ctx.beginPath();
    ctx.moveTo(x - w * 0.05, y + h * 0.32);
    ctx.quadraticCurveTo(x + w * 0.35, y - h * 0.55, x + w * 0.78, y + h * 0.32);
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * Strict micro-tree scale ratio (`0.40`, calibrated inside the `35%–45%` target window)
 * ensuring NO individual tree symbol ever exceeds settlement / capital icon scale.
 */
export const MICRO_TREE_ICON_SCALE_RATIO = 0.4;

function drawPineTreeSymbol(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  variant: number,
  theme: ThemeTokens,
): void {
  // Micro-scaled cluster of 5 tiny tapered conifer spires (each spire ~40% of legacy size)
  const tUnit = size * MICRO_TREE_ICON_SCALE_RATIO;
  const spread = size * 0.62;
  const offsets: Array<[number, number, number]> =
    variant % 2 === 0
      ? [
          [-spread * 0.62, -spread * 0.16, 0.88],
          [spread * 0.12, -spread * 0.24, 0.96],
          [spread * 0.66, -spread * 0.08, 0.82],
          [-spread * 0.24, spread * 0.22, 1.04],
          [spread * 0.36, spread * 0.26, 0.92],
        ]
      : [
          [-spread * 0.56, -spread * 0.22, 0.92],
          [spread * 0.26, -spread * 0.2, 0.86],
          [-spread * 0.12, spread * 0.04, 1.06],
          [-spread * 0.64, spread * 0.24, 0.8],
          [spread * 0.52, spread * 0.22, 0.94],
        ];

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  for (const [ox, oy, s] of offsets) {
    const cx = x + ox;
    const cy = y + oy;
    const th = tUnit * 1.12 * s;
    const tw = tUnit * 0.46 * s;

    ctx.beginPath();
    ctx.moveTo(cx, cy - th);
    ctx.lineTo(cx - tw, cy - th * 0.18);
    ctx.lineTo(cx - tw * 0.52, cy - th * 0.18);
    ctx.lineTo(cx - tw * 1.06, cy + th * 0.24);
    ctx.lineTo(cx + tw * 1.06, cy + th * 0.24);
    ctx.lineTo(cx + tw * 0.52, cy - th * 0.18);
    ctx.lineTo(cx + tw, cy - th * 0.18);
    ctx.closePath();

    ctx.fillStyle = theme.features.treeFill;
    ctx.globalAlpha = theme.isDark ? 0.84 : 0.8;
    ctx.fill();

    // Shaded eastern conifer spire facet
    ctx.beginPath();
    ctx.moveTo(cx, cy - th);
    ctx.lineTo(cx + tw, cy - th * 0.18);
    ctx.lineTo(cx + tw * 0.52, cy - th * 0.18);
    ctx.lineTo(cx + tw * 1.06, cy + th * 0.24);
    ctx.lineTo(cx, cy + th * 0.24);
    ctx.closePath();
    ctx.fillStyle = theme.features.treeStroke;
    ctx.globalAlpha = theme.isDark ? 0.24 : 0.2;
    ctx.fill();

    ctx.strokeStyle = theme.features.treeStroke;
    ctx.globalAlpha = 0.84;
    ctx.lineWidth = Math.max(0.55, tUnit * 0.12);
    ctx.beginPath();
    ctx.moveTo(cx, cy - th);
    ctx.lineTo(cx - tw, cy - th * 0.18);
    ctx.lineTo(cx - tw * 0.52, cy - th * 0.18);
    ctx.lineTo(cx - tw * 1.06, cy + th * 0.24);
    ctx.lineTo(cx + tw * 1.06, cy + th * 0.24);
    ctx.lineTo(cx + tw * 0.52, cy - th * 0.18);
    ctx.lineTo(cx + tw, cy - th * 0.18);
    ctx.closePath();
    ctx.stroke();

    // Miniature trunk tick
    ctx.beginPath();
    ctx.moveTo(cx, cy + th * 0.24);
    ctx.lineTo(cx, cy + th * 0.42);
    ctx.stroke();
  }

  ctx.restore();
}

function drawDeciduousTreeSymbol(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  variant: number,
  theme: ThemeTokens,
): void {
  // Micro-scaled deciduous woodland grove of 5 tiny scalloped broadleaf canopies (~40% legacy tree size)
  const tUnit = size * MICRO_TREE_ICON_SCALE_RATIO;
  const spread = size * 0.58;
  const cluster: Array<[number, number, number]> =
    variant % 2 === 0
      ? [
          [-spread * 0.54, -spread * 0.16, 0.88],
          [spread * 0.18, -spread * 0.24, 0.94],
          [spread * 0.62, -spread * 0.04, 0.82],
          [-spread * 0.22, spread * 0.2, 1.04],
          [spread * 0.34, spread * 0.24, 0.9],
        ]
      : [
          [-spread * 0.48, -spread * 0.2, 0.92],
          [spread * 0.34, -spread * 0.18, 0.86],
          [-spread * 0.06, spread * 0.02, 1.02],
          [-spread * 0.56, spread * 0.22, 0.82],
          [spread * 0.48, spread * 0.22, 0.94],
        ];

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (const [ox, oy, s] of cluster) {
    const cx = x + ox;
    const cy = y + oy;
    const r = tUnit * 0.42 * s;
    const shift = variant % 2 === 0 ? 1 : -1;

    // Miniature trunk
    ctx.strokeStyle = theme.features.treeStroke;
    ctx.lineWidth = Math.max(0.55, tUnit * 0.13 * s);
    ctx.globalAlpha = 0.78;
    ctx.beginPath();
    ctx.moveTo(cx, cy + r * 0.22);
    ctx.lineTo(cx, cy + r * 1.05);
    ctx.stroke();

    // Multi-lobe miniature broadleaf canopy
    ctx.beginPath();
    ctx.arc(cx - r * 0.54 * shift, cy - r * 0.08, r * 0.68, 0, Math.PI * 2);
    ctx.arc(cx + r * 0.52 * shift, cy - r * 0.04, r * 0.64, 0, Math.PI * 2);
    ctx.arc(cx, cy - r * 0.48, r * 0.78, 0, Math.PI * 2);
    ctx.fillStyle = theme.features.treeFill;
    ctx.globalAlpha = theme.isDark ? 0.82 : 0.78;
    ctx.fill();

    // Delicate shaded scalloped crown contour
    ctx.strokeStyle = theme.features.treeStroke;
    ctx.globalAlpha = 0.8;
    ctx.lineWidth = Math.max(0.52, tUnit * 0.11 * s);
    ctx.beginPath();
    ctx.arc(cx, cy - r * 0.36, r * 0.88, Math.PI * 0.92, Math.PI * 2.08);
    ctx.stroke();
  }

  ctx.restore();
}

function drawPalmTreeSymbol(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  variant: number,
  theme: ThemeTokens,
): void {
  // Micro-scaled tropical grove of 3 miniature arching palms + tiny low undergrowth (~40% legacy tree size)
  const tUnit = size * MICRO_TREE_ICON_SCALE_RATIO;
  const spread = size * 0.56;
  const dir = variant % 2 === 0 ? 1 : -1;
  const palms: Array<[number, number, number, number]> = [
    [-dir * spread * 0.46, -spread * 0.08, 0.86, -dir],
    [dir * spread * 0.44, spread * 0.06, 0.82, dir],
    [0, spread * 0.16, 1.0, dir],
  ];

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Miniature low tropical understory cluster
  ctx.fillStyle = theme.features.treeFill;
  ctx.globalAlpha = theme.isDark ? 0.68 : 0.62;
  ctx.beginPath();
  ctx.arc(x - dir * spread * 0.24, y + spread * 0.24, tUnit * 0.38, Math.PI, Math.PI * 2);
  ctx.arc(x + dir * spread * 0.22, y + spread * 0.26, tUnit * 0.34, Math.PI, Math.PI * 2);
  ctx.fill();

  for (const [ox, oy, s, lean] of palms) {
    const px = x + ox;
    const py = y + oy;
    const topX = px + lean * tUnit * 0.32 * s;
    const topY = py - tUnit * 0.88 * s;

    ctx.strokeStyle = theme.features.treeStroke;
    ctx.lineWidth = Math.max(0.6, tUnit * 0.14 * s);
    ctx.globalAlpha = 0.86;

    // Slender curved tropical trunk
    ctx.beginPath();
    ctx.moveTo(px, py + tUnit * 0.24 * s);
    ctx.quadraticCurveTo(px + lean * tUnit * 0.09 * s, py - tUnit * 0.28 * s, topX, topY);
    ctx.stroke();

    // Miniature radiating palm fronds
    const frondAngles = [-2.6, -1.9, -1.1, -0.35, 0.28];
    ctx.lineWidth = Math.max(0.52, tUnit * 0.12 * s);
    for (const ang of frondAngles) {
      const len = tUnit * 0.56 * s;
      const fx = topX + Math.cos(ang) * len;
      const fy = topY + Math.sin(ang) * len + tUnit * 0.16 * s;
      ctx.beginPath();
      ctx.moveTo(topX, topY);
      ctx.quadraticCurveTo(
        (topX + fx) * 0.5,
        Math.min(topY, fy) - tUnit * 0.15 * s,
        fx,
        fy,
      );
      ctx.stroke();
    }
  }
  ctx.restore();
}

function drawDuneSymbol(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  theme: ThemeTokens,
): void {
  const w = size * 1.08;
  const h = size * 0.36;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = theme.features.duneStroke;
  ctx.lineWidth = Math.max(0.85, size * 0.085);
  ctx.globalAlpha = 0.78;

  // Primary wind-swept dune crest
  ctx.beginPath();
  ctx.moveTo(x - w * 0.62, y + h * 0.36);
  ctx.quadraticCurveTo(x - w * 0.08, y - h * 0.92, x + w * 0.56, y + h * 0.2);
  ctx.stroke();

  // Subtle shaded slip-face line
  ctx.globalAlpha = 0.38;
  ctx.lineWidth = Math.max(0.7, size * 0.065);
  ctx.beginPath();
  ctx.moveTo(x - w * 0.04, y - h * 0.32);
  ctx.quadraticCurveTo(x + w * 0.18, y + h * 0.04, x + w * 0.52, y + h * 0.22);
  ctx.stroke();

  // Secondary foreground dune ripple
  ctx.globalAlpha = 0.5;
  ctx.lineWidth = Math.max(0.78, size * 0.075);
  ctx.beginPath();
  ctx.moveTo(x - w * 0.28, y + h * 0.74);
  ctx.quadraticCurveTo(x + w * 0.18, y + h * 0.08, x + w * 0.66, y + h * 0.62);
  ctx.stroke();
  ctx.restore();
}

function drawMarshSymbol(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  theme: ThemeTokens,
): void {
  const w = size * 0.88;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = theme.water.riverStroke;
  ctx.lineWidth = Math.max(0.8, size * 0.08);
  ctx.globalAlpha = 0.74;

  // Water ripples
  ctx.beginPath();
  ctx.moveTo(x - w * 0.56, y + size * 0.12);
  ctx.lineTo(x + w * 0.56, y + size * 0.12);
  ctx.moveTo(x - w * 0.34, y + size * 0.34);
  ctx.lineTo(x + w * 0.4, y + size * 0.34);
  ctx.stroke();

  // Sedge reed tufts + subtle cattail heads
  ctx.strokeStyle = theme.features.treeStroke;
  ctx.globalAlpha = 0.84;
  ctx.beginPath();
  ctx.moveTo(x - w * 0.22, y + size * 0.12);
  ctx.lineTo(x - w * 0.32, y - size * 0.26);
  ctx.moveTo(x - w * 0.04, y + size * 0.12);
  ctx.lineTo(x - w * 0.06, y - size * 0.38);
  ctx.moveTo(x + w * 0.12, y + size * 0.12);
  ctx.lineTo(x + w * 0.16, y - size * 0.32);
  ctx.moveTo(x + w * 0.26, y + size * 0.12);
  ctx.lineTo(x + w * 0.36, y - size * 0.22);
  ctx.stroke();

  // Tiny cattail reed head accents
  ctx.lineWidth = Math.max(1.5, size * 0.15);
  ctx.beginPath();
  ctx.moveTo(x - w * 0.055, y - size * 0.24);
  ctx.lineTo(x - w * 0.06, y - size * 0.34);
  ctx.moveTo(x + w * 0.14, y - size * 0.2);
  ctx.lineTo(x + w * 0.155, y - size * 0.29);
  ctx.stroke();
  ctx.restore();
}

/**
 * Renders terrain feature symbols depth-sorted north-to-south,
 * supporting 3-tier Zoom LOD filtering and optional viewport frustum culling.
 */
export function drawFeatureSymbols(
  ctx: CanvasRenderingContext2D,
  symbols: readonly RenderedFeatureSymbol[],
  theme: ThemeTokens,
  options: DrawFeatureSymbolsOptions = {},
): void {
  if (!symbols.length) return;

  const lodTier = options.lodTier;
  const bounds = options.visibleWorldBounds;
  const pad = 42;

  const visibleSymbols: RenderedFeatureSymbol[] = [];
  for (let i = 0; i < symbols.length; i += 1) {
    const sym = symbols[i];
    if (lodTier === 'world') {
      // At world overview zoom, retain major mountain ranges & volcanoes plus sparse canopy anchors;
      // hide fine hills, dunes, marsh reeds, and dense secondary trees.
      if (sym.kind === 'hill' || sym.kind === 'dune' || sym.kind === 'marsh') {
        continue;
      }
      if (
        (sym.kind === 'pine_tree' ||
          sym.kind === 'deciduous_tree' ||
          sym.kind === 'palm_tree') &&
        sym.cellId % 4 !== 0
      ) {
        continue;
      }
    }
    if (
      bounds &&
      (sym.position[0] < bounds[0] - pad ||
        sym.position[0] > bounds[2] + pad ||
        sym.position[1] < bounds[1] - pad ||
        sym.position[1] > bounds[3] + pad)
    ) {
      continue;
    }
    visibleSymbols.push(sym);
  }

  if (!visibleSymbols.length) return;
  const sorted = visibleSymbols.sort((a, b) => a.position[1] - b.position[1]);

  for (const sym of sorted) {
    const [x, y] = sym.position;
    const baseSize = Math.max(6, Math.min(26, 12 * (sym.scale || 1)));

    switch (sym.kind) {
      case 'mountain':
        drawMountainSymbol(ctx, x, y, baseSize * 1.15, sym.variant, theme, false);
        break;
      case 'volcano':
        drawMountainSymbol(ctx, x, y, baseSize * 1.22, sym.variant, theme, true);
        break;
      case 'hill':
        drawHillSymbol(ctx, x, y, baseSize * 0.95, sym.variant, theme);
        break;
      case 'pine_tree':
        drawPineTreeSymbol(ctx, x, y, baseSize * 0.86, sym.variant, theme);
        break;
      case 'deciduous_tree':
        drawDeciduousTreeSymbol(ctx, x, y, baseSize * 0.86, sym.variant, theme);
        break;
      case 'palm_tree':
        drawPalmTreeSymbol(ctx, x, y, baseSize * 0.88, sym.variant, theme);
        break;
      case 'dune':
        drawDuneSymbol(ctx, x, y, baseSize * 0.92, theme);
        break;
      case 'marsh':
        drawMarshSymbol(ctx, x, y, baseSize * 0.88, theme);
        break;
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Settlements, Annotations & Dynamic Overlay Pins (Canvas 2D / PNG)          */
/* -------------------------------------------------------------------------- */

export function getSettlementRadius(kind: SettlementEntity['kind']): number {
  switch (kind) {
    case 'capital':
      return 7.5;
    case 'city':
      return 5.8;
    case 'airport':
      return 5.8;
    case 'fortress':
      return 5.6;
    case 'port':
      return 5.4;
    case 'landmark':
      return 5.0;
    case 'ruin':
      return 4.6;
    case 'town':
      return 4.5;
    case 'village':
      return 2.8;
    default:
      return 3.5;
  }
}

export function drawSettlementIcon(
  ctx: CanvasRenderingContext2D,
  settlement: SettlementEntity,
  theme: ThemeTokens,
  scaleComp = 1,
): void {
  const [x, y] = settlement.position;
  const r = getSettlementRadius(settlement.kind) * scaleComp;
  const isRuined = settlement.status === 'ruined';
  const isDamaged = settlement.status === 'damaged';
  const isBuilding = settlement.status === 'building';

  const fill = isRuined
    ? theme.settlements.ruinedColor
    : settlement.kind === 'capital'
      ? theme.settlements.capitalFill
      : settlement.kind === 'city' ||
          settlement.kind === 'fortress' ||
          settlement.kind === 'port' ||
          settlement.kind === 'airport'
        ? theme.settlements.cityFill
        : theme.settlements.townFill;

  const stroke = isRuined
    ? theme.settlements.ruinedColor
    : settlement.kind === 'capital'
      ? theme.settlements.capitalStroke
      : settlement.kind === 'city' ||
          settlement.kind === 'fortress' ||
          settlement.kind === 'port' ||
          settlement.kind === 'airport'
        ? theme.settlements.cityStroke
        : theme.settlements.townStroke;

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // Crisp halo backing so icons pop on any terrain, realm, or backdrop artwork
  ctx.beginPath();
  ctx.arc(
    x,
    y,
    r + (settlement.kind === 'village' ? 1.5 : 2.2) * scaleComp,
    0,
    Math.PI * 2,
  );
  ctx.fillStyle = theme.typography.haloColor;
  ctx.globalAlpha = settlement.kind === 'village' ? 0.58 : 0.74;
  ctx.fill();
  ctx.globalAlpha = isRuined ? 0.72 : 1;

  if (settlement.kind === 'capital') {
    // Outer regal double ring
    ctx.beginPath();
    ctx.arc(x, y, r * 1.12, 0, Math.PI * 2);
    ctx.fillStyle = theme.typography.haloColor;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.6 * scaleComp;
    ctx.stroke();

    // 5-point crown star
    const star = buildStarPolygon(x, y, r * 0.92, r * 0.42, 5);
    ctx.beginPath();
    star.forEach((pt, idx) => {
      if (idx === 0) ctx.moveTo(pt[0], pt[1]);
      else ctx.lineTo(pt[0], pt[1]);
    });
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.1 * scaleComp;
    ctx.stroke();
  } else if (settlement.kind === 'fortress') {
    // Heraldic shield bastion
    ctx.beginPath();
    ctx.moveTo(x - r * 0.85, y - r * 0.85);
    ctx.lineTo(x + r * 0.85, y - r * 0.85);
    ctx.lineTo(x + r * 0.85, y + r * 0.15);
    ctx.quadraticCurveTo(x, y + r * 1.12, x - r * 0.85, y + r * 0.15);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.5 * scaleComp;
    ctx.stroke();
  } else if (settlement.kind === 'port') {
    // Anchor inside badge
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.35 * scaleComp;
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(x, y - r * 0.55);
    ctx.lineTo(x, y + r * 0.52);
    ctx.moveTo(x - r * 0.42, y - r * 0.18);
    ctx.lineTo(x + r * 0.42, y - r * 0.18);
    ctx.moveTo(x - r * 0.5, y + r * 0.18);
    ctx.quadraticCurveTo(x, y + r * 0.72, x + r * 0.5, y + r * 0.18);
    ctx.stroke();
  } else if (settlement.kind === 'airport') {
    // World-consistent aviation / airship harbor badge: modern jetliner strictly on modern-atlas,
    // antique gold-ochre / muted ink-teal airship-compass emblem on parchment / dark / tracing.
    const airStyle = resolveAirLaneVisualStyle(theme);
    const aviationAccent = isRuined
      ? theme.settlements.ruinedColor
      : airStyle.color;
    ctx.beginPath();
    ctx.arc(x, y, r * 1.06, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = aviationAccent;
    ctx.lineWidth = 1.5 * scaleComp;
    ctx.stroke();

    // Subtle bearing guide behind emblem
    ctx.save();
    ctx.strokeStyle = aviationAccent;
    ctx.globalAlpha *= 0.35;
    ctx.lineWidth = 0.9 * scaleComp;
    ctx.beginPath();
    ctx.moveTo(x - r * 0.62, y + r * 0.62);
    ctx.lineTo(x + r * 0.62, y - r * 0.62);
    ctx.stroke();
    ctx.restore();

    if (airStyle.useModernJetliner) {
      drawAirplaneGlyph(
        ctx,
        x,
        y,
        -Math.PI * 0.25,
        r * 0.68,
        isRuined ? theme.settlements.ruinedColor : stroke,
        fill,
      );
    } else {
      drawAirshipCompassGlyph(
        ctx,
        x,
        y,
        -Math.PI * 0.25,
        r * 0.66,
        isRuined ? theme.settlements.ruinedColor : stroke,
        fill,
      );
    }
  } else if (settlement.kind === 'city') {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.55 * scaleComp;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(x, y, r * 0.42, 0, Math.PI * 2);
    ctx.fillStyle = stroke;
    ctx.fill();
  } else if (settlement.kind === 'landmark') {
    ctx.beginPath();
    ctx.moveTo(x, y - r * 1.05);
    ctx.lineTo(x + r * 0.82, y);
    ctx.lineTo(x, y + r * 1.05);
    ctx.lineTo(x - r * 0.82, y);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.35 * scaleComp;
    ctx.stroke();
  } else if (settlement.kind === 'ruin') {
    ctx.beginPath();
    ctx.arc(x, y, r * 0.82, Math.PI * 0.2, Math.PI * 1.75);
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.45 * scaleComp;
    ctx.stroke();
  } else if (settlement.kind === 'village') {
    // Distinctly lighter, smaller open hollow micro-dot separating village from town
    ctx.globalAlpha *= 0.86;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = theme.typography.haloColor;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.05 * scaleComp;
    ctx.stroke();
  } else {
    // town: crisp filled circle + subtle center pip (heavier than village, lighter than city)
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.35 * scaleComp;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(x, y, r * 0.26, 0, Math.PI * 2);
    ctx.fillStyle = stroke;
    ctx.globalAlpha *= 0.65;
    ctx.fill();
  }

  // Living World status indicators
  if (isBuilding) {
    ctx.save();
    ctx.strokeStyle = theme.settlements.buildingColor;
    ctx.lineWidth = 1.5 * scaleComp;
    ctx.setLineDash([3 * scaleComp, 2.5 * scaleComp]);
    ctx.beginPath();
    ctx.arc(x, y, r + 3.6 * scaleComp, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  } else if (isDamaged) {
    const bx = x + r * 0.95;
    const by = y - r * 0.95;
    const br = 3.8 * scaleComp;
    ctx.beginPath();
    ctx.moveTo(bx, by - br);
    ctx.lineTo(bx + br, by + br * 0.85);
    ctx.lineTo(bx - br, by + br * 0.85);
    ctx.closePath();
    ctx.fillStyle = theme.settlements.damagedColor;
    ctx.fill();
    ctx.strokeStyle = theme.typography.haloColor;
    ctx.lineWidth = 1.0 * scaleComp;
    ctx.stroke();
  } else if (isRuined) {
    const s = r * 0.72;
    ctx.strokeStyle = theme.settlements.ruinedColor;
    ctx.lineWidth = 1.6 * scaleComp;
    ctx.beginPath();
    ctx.moveTo(x - s, y - s);
    ctx.lineTo(x + s, y + s);
    ctx.moveTo(x + s, y - s);
    ctx.lineTo(x - s, y + s);
    ctx.stroke();
  }

  ctx.restore();
}

export function drawAnnotationMarker(
  ctx: CanvasRenderingContext2D,
  annotation: AnnotationEntity,
  theme: ThemeTokens,
  scaleComp = 1,
): void {
  const badge = resolveAnnotationBadgeKind(annotation);
  const color = annotation.style?.color ?? theme.overlays.questColor;
  const [x, y] = annotation.position;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (badge==='airport') {
    for(const {points,fill,outline} of airportSymbol(annotation.position,annotation.polygon,scaleComp,Number(annotation.extensions?.['wms.planRef']?.runways))){
      ctx.beginPath();ctx.moveTo(...points[0]);
      for(const p of points.slice(1))ctx.lineTo(...p);
      ctx.closePath();ctx.fillStyle=fill;ctx.fill();
      if(outline){ctx.strokeStyle=outline;ctx.lineWidth=1.2*scaleComp;ctx.stroke();}
    }
    ctx.restore();
    return;
  }
  if (badge === 'area' && annotation.polygon && annotation.polygon.length >= 3) {
    ctx.beginPath();
    annotation.polygon.forEach((pt, idx) => {
      if (idx === 0) ctx.moveTo(pt[0], pt[1]);
      else ctx.lineTo(pt[0], pt[1]);
    });
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.16;
    ctx.fill();
    ctx.globalAlpha = 0.8;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5 * scaleComp;
    ctx.setLineDash([5 * scaleComp, 4 * scaleComp]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
    return;
  }

  if (badge === 'label') {
    ctx.restore();
    return;
  }

  const r = 5.5 * scaleComp;
  if (badge === 'warning') {
    ctx.beginPath();
    ctx.moveTo(x, y - r * 1.15);
    ctx.lineTo(x + r * 1.1, y + r * 0.9);
    ctx.lineTo(x - r * 1.1, y + r * 0.9);
    ctx.closePath();
    ctx.fillStyle = theme.overlays.alertColor;
    ctx.fill();
    ctx.strokeStyle = theme.typography.haloColor;
    ctx.lineWidth = 1.3 * scaleComp;
    ctx.stroke();
  } else if (badge === 'battle') {
    ctx.beginPath();
    ctx.arc(x, y, r * 1.1, 0, Math.PI * 2);
    ctx.fillStyle = theme.typography.haloColor;
    ctx.globalAlpha = 0.85;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = theme.overlays.armyColor;
    ctx.lineWidth = 1.6 * scaleComp;
    ctx.beginPath();
    ctx.moveTo(x - r * 0.72, y - r * 0.72);
    ctx.lineTo(x + r * 0.72, y + r * 0.72);
    ctx.moveTo(x + r * 0.72, y - r * 0.72);
    ctx.lineTo(x - r * 0.72, y + r * 0.72);
    ctx.stroke();
  } else {
    // Classic map pin teardrop
    ctx.beginPath();
    ctx.arc(x, y - r * 0.65, r * 0.72, Math.PI * 0.8, Math.PI * 2.2);
    ctx.lineTo(x, y + r * 0.5);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = theme.typography.haloColor;
    ctx.lineWidth = 1.25 * scaleComp;
    ctx.stroke();
  }

  ctx.restore();
}

export function drawOverlayPin(
  ctx: CanvasRenderingContext2D,
  pin: TransientOverlayPin,
  theme: ThemeTokens,
  scaleComp = 1,
): void {
  const color = resolveOverlayPinColor(pin, theme);
  const [x, y] = pin.position;
  const r = 7.2 * scaleComp;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Trajectory path beneath dynamic token
  if (pin.path && pin.path.length >= 2) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.7;
    ctx.lineWidth = 2.0 * scaleComp;
    ctx.setLineDash([5 * scaleComp, 4 * scaleComp]);
    ctx.beginPath();
    pin.path.forEach((pt, idx) => {
      if (idx === 0) ctx.moveTo(pt[0], pt[1]);
      else ctx.lineTo(pt[0], pt[1]);
    });
    ctx.stroke();
    ctx.restore();
  }

  // Outer beacon halo
  ctx.beginPath();
  ctx.arc(x, y, r * 1.48, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.22;
  ctx.fill();
  ctx.globalAlpha = 1;

  // Token medallion
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.strokeStyle = theme.typography.haloColor;
  ctx.lineWidth = 1.8 * scaleComp;
  ctx.stroke();

  // Inner symbol glyph
  ctx.strokeStyle = '#ffffff';
  ctx.fillStyle = '#ffffff';
  ctx.lineWidth = 1.4 * scaleComp;
  if (pin.kind === 'party') {
    // Pennant flag
    ctx.beginPath();
    ctx.moveTo(x - r * 0.25, y + r * 0.45);
    ctx.lineTo(x - r * 0.25, y - r * 0.45);
    ctx.lineTo(x + r * 0.45, y - r * 0.15);
    ctx.lineTo(x - r * 0.25, y + r * 0.12);
    ctx.stroke();
  } else if (pin.kind === 'army') {
    // Crossed swords
    ctx.beginPath();
    ctx.moveTo(x - r * 0.4, y - r * 0.4);
    ctx.lineTo(x + r * 0.4, y + r * 0.4);
    ctx.moveTo(x + r * 0.4, y - r * 0.4);
    ctx.lineTo(x - r * 0.4, y + r * 0.4);
    ctx.stroke();
  } else if (pin.kind === 'quest') {
    // Diamond star
    ctx.beginPath();
    ctx.moveTo(x, y - r * 0.5);
    ctx.lineTo(x + r * 0.42, y);
    ctx.lineTo(x, y + r * 0.5);
    ctx.lineTo(x - r * 0.42, y);
    ctx.closePath();
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.arc(x, y, r * 0.28, 0, Math.PI * 2);
    ctx.fill();
  }

  // Pin label pill
  if (pin.label) {
    const fontSize = Math.max(10, 11.5 * scaleComp);
    ctx.font = `600 ${fontSize}px ${theme.typography.sansFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.strokeStyle = theme.typography.haloColor;
    ctx.lineWidth = 3.2 * scaleComp;
    ctx.strokeText(pin.label, x, y + r + 3 * scaleComp);
    ctx.fillStyle = theme.typography.settlementColor;
    ctx.fillText(pin.label, x, y + r + 3 * scaleComp);
  }

  ctx.restore();
}

/* -------------------------------------------------------------------------- */
/* Cartographic Decorations: Compass Rose, Scale Bar, Frame, Vignette, Legend */
/* -------------------------------------------------------------------------- */

/**
 * Draws an ornate 8-point cartographic compass rose in screen/export pixels.
 */
export function drawCompassRose(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  theme: ThemeTokens,
): void {
  const r = Math.max(18, radius);
  const inner = r * 0.26;
  const sub = r * 0.68;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // Translucent backing disc for crisp legibility over any terrain or dark ocean
  ctx.beginPath();
  ctx.arc(0, 0, r * 1.08, 0, Math.PI * 2);
  ctx.fillStyle = theme.isDark
    ? 'rgba(6, 13, 24, 0.78)'
    : 'rgba(255, 250, 240, 0.56)';
  ctx.fill();
  if (theme.isDark) {
    ctx.strokeStyle = theme.decorations.compassSecondary;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 0.9;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // Outer degree ring
  ctx.beginPath();
  ctx.arc(0, 0, r * 0.88, 0, Math.PI * 2);
  ctx.strokeStyle = theme.decorations.compassSecondary;
  ctx.lineWidth = 1.1;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(0, 0, r * 0.78, 0, Math.PI * 2);
  ctx.globalAlpha = 0.5;
  ctx.lineWidth = 0.8;
  ctx.stroke();
  ctx.globalAlpha = 1;

  // Intercardinal points (NE, SE, SW, NW)
  for (let i = 0; i < 4; i += 1) {
    const angle = Math.PI * 0.25 + (i * Math.PI) / 2;
    ctx.save();
    ctx.rotate(angle);

    ctx.beginPath();
    ctx.moveTo(0, -sub);
    ctx.lineTo(inner * 0.58, 0);
    ctx.lineTo(0, 0);
    ctx.closePath();
    ctx.fillStyle = theme.decorations.compassSecondary;
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(0, -sub);
    ctx.lineTo(-inner * 0.58, 0);
    ctx.lineTo(0, 0);
    ctx.closePath();
    ctx.fillStyle = theme.typography.haloColor;
    ctx.fill();
    ctx.strokeStyle = theme.decorations.compassSecondary;
    ctx.lineWidth = 0.8;
    ctx.stroke();

    ctx.restore();
  }

  // Cardinal points (N, E, S, W) with beveled light/dark halves
  for (let i = 0; i < 4; i += 1) {
    const angle = (i * Math.PI) / 2;
    ctx.save();
    ctx.rotate(angle);

    ctx.beginPath();
    ctx.moveTo(0, -r);
    ctx.lineTo(inner, 0);
    ctx.lineTo(0, 0);
    ctx.closePath();
    ctx.fillStyle = theme.decorations.compassPrimary;
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(0, -r);
    ctx.lineTo(-inner, 0);
    ctx.lineTo(0, 0);
    ctx.closePath();
    ctx.fillStyle = theme.typography.haloColor;
    ctx.fill();
    ctx.strokeStyle = theme.decorations.compassPrimary;
    ctx.lineWidth = 0.95;
    ctx.stroke();

    ctx.restore();
  }

  // Center pin
  ctx.beginPath();
  ctx.arc(0, 0, Math.max(2.2, r * 0.085), 0, Math.PI * 2);
  ctx.fillStyle = theme.decorations.compassPrimary;
  ctx.fill();

  // Cardinal letters
  const fontSize = Math.max(9, Math.round(r * 0.34));
  const fontFamily =
    theme.id === 'dark-tactical'
      ? theme.typography.monoFamily
      : theme.id === 'modern-atlas'
        ? theme.typography.sansFamily
        : theme.typography.serifFamily;
  ctx.font = `700 ${fontSize}px ${fontFamily}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.strokeStyle = theme.typography.haloColor;
  ctx.lineWidth = 2.6;
  ctx.fillStyle = theme.decorations.compassPrimary;

  const labelDist = r * 1.24;
  const dirs: Array<[string, number, number]> = [
    ['N', 0, -labelDist],
    ['E', labelDist, 0],
    ['S', 0, labelDist],
    ['W', -labelDist, 0],
  ];
  for (const [ch, dx, dy] of dirs) {
    ctx.strokeText(ch, dx, dy);
    ctx.fillText(ch, dx, dy);
  }

  ctx.restore();
}

/**
 * Draws an alternating cartographic scale bar synchronized to real map units.
 */
export function drawScaleBar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  metrics: ScaleBarMetrics,
  theme: ThemeTokens,
): void {
  const w = Math.max(44, metrics.pixelWidth);
  const h = 6;
  const segCount = 4;
  const segW = w / segCount;

  ctx.save();

  // Measure tick labels upfront so adjacent labels NEVER collide (e.g. "125250 km")
  const fontFamily =
    theme.id === 'dark-tactical'
      ? theme.typography.monoFamily
      : theme.typography.sansFamily;
  ctx.font = `600 10.5px ${fontFamily}`;

  const zeroText = '0';
  const halfText = metrics.halfLabel ?? formatScaleNumber(metrics.halfDistance);
  const endText = metrics.label;

  const zeroW = ctx.measureText(zeroText).width;
  const halfW = ctx.measureText(halfText).width;
  const endW = ctx.measureText(endText).width;

  const minGap = 12;
  const endAnchorRight = Math.max(x + w + 6, x + zeroW + minGap + endW);
  const zeroRight = x + zeroW;
  const halfCenter = x + w * 0.5;
  const halfLeft = halfCenter - halfW * 0.5;
  const halfRight = halfCenter + halfW * 0.5;
  const endLeft = endAnchorRight - endW;

  const showHalfLabel =
    w >= 120 &&
    halfLeft - zeroRight >= minGap &&
    endLeft - halfRight >= minGap;

  // Soft low-glare translucent card backdrop harmonious across all 4 built-in themes
  const boxX = x - 10;
  const boxRight = Math.max(x + w + 16, endAnchorRight + 10);
  const boxW = boxRight - boxX;

  const backingFill = theme.isDark
    ? 'rgba(10, 18, 32, 0.72)'
    : theme.id === 'tracing-overlay'
      ? 'rgba(255, 255, 255, 0.76)'
      : theme.id === 'modern-atlas'
        ? 'rgba(248, 250, 252, 0.74)'
        : 'rgba(251, 245, 232, 0.72)';

  ctx.fillStyle = backingFill;
  ctx.strokeStyle = theme.decorations.scaleBarStroke;
  ctx.globalAlpha = theme.isDark ? 0.9 : 0.86;
  ctx.lineWidth = 0.85;
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(boxX, y - 20, boxW, 34, 6);
  } else {
    ctx.rect(boxX, y - 20, boxW, 34);
  }
  ctx.fill();
  ctx.globalAlpha = theme.isDark ? 0.34 : 0.24;
  ctx.stroke();
  ctx.globalAlpha = 1;

  // Alternating segments
  for (let i = 0; i < segCount; i += 1) {
    ctx.fillStyle =
      i % 2 === 0 ? theme.decorations.scaleBarFill : theme.typography.haloColor;
    ctx.fillRect(x + i * segW, y, segW, h);
  }
  ctx.strokeStyle = theme.decorations.scaleBarStroke;
  ctx.lineWidth = 1.1;
  ctx.strokeRect(x, y, w, h);

  // Tick labels with subtle halo in dark themes for crisp contrast
  const labelColor = theme.isDark ? '#e0f2fe' : theme.decorations.scaleBarFill;
  ctx.textBaseline = 'bottom';
  ctx.fillStyle = labelColor;
  ctx.strokeStyle = theme.typography.haloColor;
  ctx.lineWidth = 2.4;
  ctx.lineJoin = 'round';

  const paintLabel = (text: string, lx: number, align: CanvasTextAlign): void => {
    ctx.textAlign = align;
    if (theme.isDark) {
      ctx.strokeText(text, lx, y - 4);
    }
    ctx.fillText(text, lx, y - 4);
  };

  paintLabel(zeroText, x, 'left');
  if (showHalfLabel) {
    paintLabel(halfText, halfCenter, 'center');
  }
  paintLabel(endText, endAnchorRight, 'right');

  ctx.restore();
}

/**
 * Draws edge vignette and theme-styled cartographic frame.
 */
export function drawMapFrameAndVignette(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  theme: ThemeTokens,
  options: { vignette?: boolean; frame?: boolean } = {},
): void {
  const showVignette = options.vignette ?? true;
  const showFrame = options.frame ?? false;

  if (showVignette && theme.decorations.vignetteOpacity > 0) {
    ctx.save();
    const cx = width * 0.5;
    const cy = height * 0.5;
    const outerR = Math.hypot(width, height) * 0.56;
    const innerR = outerR * 0.54;
    const grad = ctx.createRadialGradient(cx, cy, innerR, cx, cy, outerR);
    grad.addColorStop(0, 'rgba(0,0,0,0)');
    grad.addColorStop(1, theme.decorations.vignetteColor);
    ctx.globalAlpha = theme.decorations.vignetteOpacity;
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
    ctx.restore();
  }

  if (showFrame) {
    const pad = Math.max(10, Math.min(width, height) * 0.015);
    ctx.save();
    ctx.strokeStyle = theme.decorations.frameStroke;
    ctx.lineWidth = 1.6;
    ctx.globalAlpha = 0.72;
    ctx.strokeRect(pad, pad, width - pad * 2, height - pad * 2);

    ctx.lineWidth = 0.8;
    ctx.globalAlpha = 0.48;
    ctx.strokeRect(
      pad + 4,
      pad + 4,
      width - (pad + 4) * 2,
      height - (pad + 4) * 2,
    );
    ctx.restore();
  }
}

/**
 * Draws an export title cartouche banner (used when decorations.title is enabled).
 */
export function drawExportTitleCartouche(
  ctx: CanvasRenderingContext2D,
  title: string,
  subtitle: string | undefined,
  width: number,
  theme: ThemeTokens,
): void {
  if (!title.trim()) return;
  ctx.save();

  const fontFamily =
    theme.id === 'parchment-fantasy'
      ? theme.typography.serifFamily
      : theme.typography.sansFamily;

  ctx.font = `700 22px ${fontFamily}`;
  const titleW = ctx.measureText(title).width;
  const boxW = Math.max(220, Math.min(width * 0.56, titleW + 56));
  const boxH = subtitle ? 64 : 46;
  const x = (width - boxW) * 0.5;
  const y = 24;

  ctx.fillStyle = theme.isDark
    ? 'rgba(13, 21, 34, 0.88)'
    : 'rgba(253, 249, 240, 0.9)';
  ctx.fillRect(x, y, boxW, boxH);

  ctx.strokeStyle = theme.decorations.frameStroke;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(x, y, boxW, boxH);
  ctx.lineWidth = 0.75;
  ctx.globalAlpha = 0.55;
  ctx.strokeRect(x + 3, y + 3, boxW - 6, boxH - 6);
  ctx.globalAlpha = 1;

  ctx.fillStyle = theme.typography.realmColor;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(title, x + boxW * 0.5, y + (subtitle ? 24 : boxH * 0.5));

  if (subtitle) {
    ctx.font = `500 11.5px ${theme.typography.sansFamily}`;
    ctx.fillStyle = theme.ui.textSecondary;
    ctx.fillText(subtitle, x + boxW * 0.5, y + 46);
  }

  ctx.restore();
}

/**
 * Draws a compact export legend box (used when decorations.legend is enabled).
 */
export function drawExportLegend(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  theme: ThemeTokens,
  realms: readonly RenderedRealm[],
): void {
  const shownRealms = realms.slice(0, 5);
  const rows = 4 + shownRealms.length;
  const boxW = 186;
  const boxH = 26 + rows * 19;

  ctx.save();
  ctx.fillStyle = theme.isDark
    ? 'rgba(13, 21, 34, 0.86)'
    : 'rgba(253, 249, 240, 0.88)';
  ctx.fillRect(x, y, boxW, boxH);
  ctx.strokeStyle = theme.decorations.frameStroke;
  ctx.lineWidth = 1.2;
  ctx.strokeRect(x, y, boxW, boxH);

  ctx.font = `700 12px ${theme.typography.sansFamily}`;
  ctx.fillStyle = theme.typography.realmColor;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('图例 / LEGEND', x + 12, y + 16);

  let cy = y + 36;
  const drawRow = (label: string, drawGlyph: () => void): void => {
    drawGlyph();
    ctx.font = `500 11px ${theme.typography.sansFamily}`;
    ctx.fillStyle = theme.typography.settlementColor;
    ctx.fillText(label, x + 42, cy);
    cy += 19;
  };

  drawRow('首都 / Capital', () => {
    const star = buildStarPolygon(x + 22, cy, 6, 2.7, 5);
    ctx.beginPath();
    star.forEach((p, idx) =>
      idx === 0 ? ctx.moveTo(p[0], p[1]) : ctx.lineTo(p[0], p[1]),
    );
    ctx.closePath();
    ctx.fillStyle = theme.settlements.capitalFill;
    ctx.fill();
    ctx.strokeStyle = theme.settlements.capitalStroke;
    ctx.lineWidth = 1;
    ctx.stroke();
  });

  drawRow('铁路 / Railway', () => {
    ctx.strokeStyle = theme.routes.railwayColor;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(x + 12, cy);
    ctx.lineTo(x + 34, cy);
    ctx.stroke();
    ctx.strokeStyle = theme.routes.railwayTieColor;
    ctx.lineWidth = 1.2;
    for (let tx = x + 15; tx <= x + 31; tx += 5) {
      ctx.beginPath();
      ctx.moveTo(tx, cy - 3.5);
      ctx.lineTo(tx, cy + 3.5);
      ctx.stroke();
    }
  });

  drawRow('公路 / Road', () => {
    ctx.strokeStyle = theme.routes.roadColor;
    ctx.lineWidth = 1.6;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(x + 12, cy);
    ctx.lineTo(x + 34, cy);
    ctx.stroke();
    ctx.setLineDash([]);
  });

  drawRow('航线 / Sea Lane', () => {
    ctx.strokeStyle = theme.routes.seaLaneColor;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([2, 4]);
    ctx.beginPath();
    ctx.moveTo(x + 12, cy);
    ctx.lineTo(x + 34, cy);
    ctx.stroke();
    ctx.setLineDash([]);
  });

  shownRealms.forEach((realm, idx) => {
    const fill = resolveRealmPaletteColor(realm, idx, theme);
    const border = resolveRealmBorderColor(realm, idx, theme);
    drawRow(realm.name, () => {
      ctx.fillStyle = fill;
      ctx.globalAlpha = 0.6;
      ctx.fillRect(x + 14, cy - 5, 16, 10);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = border;
      ctx.lineWidth = 1.1;
      ctx.strokeRect(x + 14, cy - 5, 16, 10);
    });
  });

  ctx.restore();
}

/* -------------------------------------------------------------------------- */
/* Child Map Four-Edge External Junction Anchors (`scene.boundaryAnchors`)    */
/* -------------------------------------------------------------------------- */

export function formatBoundaryAnchorText(anchor: BoundaryAnchor): string {
  const arrow =
    anchor.edge === 'north'
      ? '↑'
      : anchor.edge === 'south'
        ? '↓'
        : anchor.edge === 'west'
          ? '←'
          : '→';
  const kindPrefix =
    anchor.kind === 'sea_lane'
      ? '⚓ '
      : anchor.kind === 'air_lane'
        ? '✈ '
        : anchor.kind === 'railway'
          ? '═ '
          : anchor.kind === 'river'
            ? '≈ '
            : '';
  const raw = anchor.label.trim();
  const base =
    anchor.targetName && !raw.includes(anchor.targetName)
      ? `${raw} · 往${anchor.targetName}`
      : raw || (anchor.targetName ? `往${anchor.targetName}` : '外部路口');
  const clipped = base.length > 22 ? `${base.slice(0, 21)}…` : base;
  const alreadyPrefixed = /^[↑↓←→⚓✈═≈]/.test(clipped);
  return alreadyPrefixed ? clipped : `${arrow} ${kindPrefix}${clipped}`;
}

function resolveBoundaryAnchorColor(
  kind: BoundaryAnchor['kind'],
  theme: ThemeTokens,
): string {
  switch (kind) {
    case 'railway':
      return theme.routes.railwayColor;
    case 'sea_lane':
      return theme.routes.seaLaneColor;
    case 'air_lane':
      return theme.isDark ? '#38bdf8' : '#0284c7';
    case 'river':
      return theme.water.riverStroke;
    case 'coastline':
      return theme.land.coastlineStroke;
    default:
      return theme.routes.roadColor;
  }
}

export interface DrawBoundaryAnchorsOptions {
  /**
   * Extra world-space top clearance (from `y = 0`) for `edge === 'north'` signpost
   * capsules so floating top UI chrome (TopBar + child-map action bar) never covers
   * north-gate / north-waterway badges. Defaults to safe clearance (`>= 76` world units).
   */
  northSafeTopWorld?: number;
  /**
   * Extra world-space bottom clearance (upward from `y = sceneHeight`) for `edge === 'south'`
   * signpost capsules so the floating bottom `TimelineBar` never covers south-gate badges.
   */
  southSafeBottomWorld?: number;
}

/**
 * Draws refined directional signpost badges along the 4 edges of a materialized child map
 * (`scene.boundaryAnchors`), showing where parent roads, rails, rivers, and sea/air lanes
 * enter the map without obstructing the central editing workspace or colliding with top chrome.
 */
export function drawBoundaryAnchors(
  ctx: CanvasRenderingContext2D,
  anchors: readonly BoundaryAnchor[],
  sceneWidth: number,
  sceneHeight: number,
  theme: ThemeTokens,
  viewportScale = 1,
  options: DrawBoundaryAnchorsOptions = {},
): void {
  if (!anchors.length) return;
  const safeScale = Math.max(0.35, Number.isFinite(viewportScale) ? viewportScale : 1);
  const inv = 1 / Math.pow(safeScale, 0.55);

  const fontSize = Math.max(9.5, Math.min(13, 11.2 * inv));
  const padX = 9 * inv;
  const pillH = Math.max(18, 22 * inv);
  const edgeInset = 18 * inv;
  const maxNorthInset = Math.max(170, sceneHeight * 0.24);
  const requestedNorthInset = Number.isFinite(options.northSafeTopWorld)
    ? options.northSafeTopWorld!
    : 0;
  const northEdgeInset = Math.min(
    maxNorthInset,
    Math.max(76, 82 * inv, requestedNorthInset),
  );
  const maxSouthInset = Math.max(96, sceneHeight * 0.14);
  const requestedSouthInset = Number.isFinite(options.southSafeBottomWorld)
    ? options.southSafeBottomWorld!
    : 0;
  const southEdgeInset = Math.min(
    maxSouthInset,
    Math.max(edgeInset, requestedSouthInset),
  );
  const stubLen = 28 * inv;

  const pillBg = theme.isDark
    ? 'rgba(13, 21, 34, 0.86)'
    : theme.id === 'tracing-overlay'
      ? 'rgba(255, 255, 255, 0.9)'
      : 'rgba(253, 249, 240, 0.9)';
  const textFill = theme.typography.settlementColor;

  ctx.save();
  ctx.font = `600 ${fontSize}px ${theme.typography.sansFamily}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // Track horizontal intervals on north/south edges to prevent adjacent signposts colliding
  const placedNorthSpans: Array<[number, number]> = [];
  const placedSouthSpans: Array<[number, number]> = [];

  for (let i = 0; i < anchors.length; i += 1) {
    const anchor = anchors[i];
    const accent = resolveBoundaryAnchorColor(anchor.kind, theme);
    const label = formatBoundaryAnchorText(anchor);
    const textW = ctx.measureText(label).width;
    const pillW = Math.min(Math.max(76 * inv, textW + padX * 2), sceneWidth * 0.34);

    const rawX = Number.isFinite(anchor.position[0])
      ? anchor.position[0]
      : anchor.edge === 'west'
        ? 0
        : anchor.edge === 'east'
          ? sceneWidth
          : anchor.edgeOffset * sceneWidth;
    const rawY = Number.isFinite(anchor.position[1])
      ? anchor.position[1]
      : anchor.edge === 'north'
        ? 0
        : anchor.edge === 'south'
          ? sceneHeight
          : anchor.edgeOffset * sceneHeight;

    let cx = rawX;
    let cy = rawY;
    let inwardX = 0;
    let inwardY = 0;
    let activeInset = edgeInset;

    if (anchor.edge === 'north') {
      cx = Math.max(pillW * 0.5 + 10, Math.min(sceneWidth - pillW * 0.5 - 10, rawX));
      activeInset = northEdgeInset;
      cy = activeInset + pillH * 0.5;
      // Nudge downward slightly only if another north pill sits directly on top horizontally
      let overlapTier = 0;
      const minX = cx - pillW * 0.5 - 4;
      const maxX = cx + pillW * 0.5 + 4;
      for (const [s0, s1] of placedNorthSpans) {
        if (!(maxX <= s0 || minX >= s1)) {
          overlapTier += 1;
        }
      }
      if (overlapTier > 0) {
        cy += overlapTier * (pillH + 6 * inv);
        activeInset = cy - pillH * 0.5;
      }
      placedNorthSpans.push([minX, maxX]);
      inwardY = 1;
    } else if (anchor.edge === 'south') {
      cx = Math.max(pillW * 0.5 + 10, Math.min(sceneWidth - pillW * 0.5 - 10, rawX));
      activeInset = southEdgeInset;
      cy = sceneHeight - activeInset - pillH * 0.5;
      let overlapTier = 0;
      const minX = cx - pillW * 0.5 - 4;
      const maxX = cx + pillW * 0.5 + 4;
      for (const [s0, s1] of placedSouthSpans) {
        if (!(maxX <= s0 || minX >= s1)) {
          overlapTier += 1;
        }
      }
      if (overlapTier > 0) {
        cy -= overlapTier * (pillH + 6 * inv);
        activeInset = sceneHeight - (cy + pillH * 0.5);
      }
      placedSouthSpans.push([minX, maxX]);
      inwardY = -1;
    } else if (anchor.edge === 'west') {
      cx = edgeInset + pillW * 0.5;
      cy = Math.max(
        northEdgeInset + pillH * 0.5,
        Math.min(sceneHeight - Math.max(14, southEdgeInset) - pillH * 0.5, rawY),
      );
      inwardX = 1;
    } else {
      cx = sceneWidth - edgeInset - pillW * 0.5;
      cy = Math.max(
        northEdgeInset + pillH * 0.5,
        Math.min(sceneHeight - Math.max(14, southEdgeInset) - pillH * 0.5, rawY),
      );
      inwardX = -1;
    }

    const edgePtX =
      anchor.edge === 'west' ? 0 : anchor.edge === 'east' ? sceneWidth : cx;
    const edgePtY =
      anchor.edge === 'north' ? 0 : anchor.edge === 'south' ? sceneHeight : cy;

    ctx.save();
    ctx.strokeStyle = accent;
    ctx.globalAlpha = 0.62;
    ctx.lineWidth = Math.max(1.2, 2.0 * inv);
    ctx.setLineDash([4 * inv, 3 * inv]);
    ctx.beginPath();
    ctx.moveTo(edgePtX, edgePtY);
    ctx.lineTo(
      edgePtX + inwardX * (activeInset + pillH + stubLen),
      edgePtY + inwardY * (activeInset + pillH + stubLen),
    );
    ctx.stroke();
    ctx.setLineDash([]);

    // Crisp entry anchor marker right at the map border so extended north/south leaders read unmistakably
    if (anchor.edge === 'north') {
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.85;
      ctx.beginPath();
      ctx.arc(edgePtX, Math.max(3, 3.2 * inv), Math.max(2.4, 3.0 * inv), 0, Math.PI * 2);
      ctx.fill();
    } else if (anchor.edge === 'south' && activeInset > edgeInset + 6) {
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.85;
      ctx.beginPath();
      ctx.arc(
        edgePtX,
        Math.min(sceneHeight - 3, sceneHeight - 3.2 * inv),
        Math.max(2.4, 3.0 * inv),
        0,
        Math.PI * 2,
      );
      ctx.fill();
    }
    ctx.restore();

    const rx = cx - pillW * 0.5;
    const ry = cy - pillH * 0.5;
    ctx.save();
    ctx.fillStyle = pillBg;
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(1.0, 1.35 * inv);
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(rx, ry, pillW, pillH, pillH * 0.45);
    } else {
      ctx.rect(rx, ry, pillW, pillH);
    }
    ctx.fill();
    ctx.globalAlpha = 0.78;
    ctx.stroke();
    ctx.globalAlpha = 1;

    ctx.fillStyle = textFill;
    ctx.fillText(label, cx, cy + 0.5 * inv);
    ctx.restore();
  }

  ctx.restore();
}
