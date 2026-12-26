/**
 * World Map Studio — Street Layout Farms, Trees, Market Stalls, Landmarks & Vertical Links
 */

import type {
  BBox,
  BlockVoidSemantic,
  CityLandmarkCategory,
  CityLandmarkSize,
  InteriorFloorMaterial,
  InteriorFloorplanSpec,
  RenderedCityLandmark,
  StreetBlockZone,
  StreetLayoutScene,
  StreetMarketStall,
  StreetTreeDot,
  ThemeTokens,
  Vec2,
} from '../../schema';
import {
  blendHexColors,
  computePitchedRoofFacets,
  computeTreeCanopyLobes,
  derivePitchedRoofColors,
  enforceCopperplateLightLuminance,
  resolveStreetZoomLod,
  type PitchedRoofShadingColors,
  type PlacedVerticalLinkPillItem,
} from '../streetLayoutGeometry';
import {
  CANVAS_PATH_CHUNK,
  clampHatchToPoly,
  clampVal,
  computePolygonBounds,
  computePolygonCentroid,
  deterministicHash,
  findLongestEdgeAngle,
  isPointNearClip,
  resolveMutedAwningColor,
  resolveVerticalLinkColor,
  safeColor,
  tracePoly,
  tracePolyOffset,
  type StreetLayoutPalette,
} from './streetCacheAndLod';


export function computeFarmFurrows(
  polygon: readonly Vec2[],
  spacing = 7.5,
): Array<[Vec2, Vec2]> {
  if (polygon.length < 3 || spacing <= 1) return [];

  const [cx, cy] = computePolygonCentroid(polygon);
  const angle = findLongestEdgeAngle(polygon);
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);

  // Rotate polygon into local frame where furrows run horizontally along local X
  const local: Vec2[] = new Array(polygon.length);
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < polygon.length; i += 1) {
    const dx = polygon[i][0] - cx;
    const dy = polygon[i][1] - cy;
    const lx = dx * cosA + dy * sinA;
    const ly = -dx * sinA + dy * cosA;
    local[i] = [lx, ly];
    if (ly < minY) minY = ly;
    if (ly > maxY) maxY = ly;
  }

  const inset = 2.4;
  if (maxY - minY < spacing * 0.9) return [];

  const segments: Array<[Vec2, Vec2]> = [];
  const n = local.length;
  const startY = minY + spacing * 0.65;
  const endY = maxY - spacing * 0.45;
  const maxLines = 48;
  const effStep = Math.max(spacing, (endY - startY) / maxLines);

  for (let y = startY; y <= endY; y += effStep) {
    const xs: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const a = local[i];
      const b = local[(i + 1) % n];
      const ay = a[1];
      const by = b[1];
      if ((ay <= y && by > y) || (by <= y && ay > y)) {
        const t = (y - ay) / (by - ay);
        xs.push(a[0] + t * (b[0] - a[0]));
      }
    }
    if (xs.length < 2) continue;
    xs.sort((u, v) => u - v);

    for (let k = 0; k + 1 < xs.length; k += 2) {
      const x0 = xs[k] + inset;
      const x1 = xs[k + 1] - inset;
      if (x1 - x0 < 5) continue;
      const p0: Vec2 = [cx + x0 * cosA - y * sinA, cy + x0 * sinA + y * cosA];
      const p1: Vec2 = [cx + x1 * cosA - y * sinA, cy + x1 * sinA + y * cosA];
      segments.push([p0, p1]);
    }
  }

  return segments;
}


export function computeParkTreeDots(polygon: readonly Vec2[], blockId: string): Vec2[] {
  if (polygon.length < 3) return [];
  const [cx, cy] = computePolygonCentroid(polygon);
  let maxDist = 0;
  for (let i = 0; i < polygon.length; i += 1) {
    const d = Math.hypot(polygon[i][0] - cx, polygon[i][1] - cy);
    if (d > maxDist) maxDist = d;
  }
  const r = Math.max(8, maxDist * 0.42);
  const hash = deterministicHash(blockId);
  const count = Math.max(3, Math.min(7, Math.floor(maxDist / 16)));
  const dots: Vec2[] = [];
  for (let i = 0; i < count; i += 1) {
    const a = ((hash % 360) * Math.PI) / 180 + (i * Math.PI * 2) / count;
    const dist = r * (0.42 + ((hash >> (i * 3)) & 7) / 14);
    dots.push([cx + Math.cos(a) * dist, cy + Math.sin(a) * dist]);
  }
  return dots;
}

/* -------------------------------------------------------------------------- */
/* 16-Category RPG Landmark Styling & Headless Placement Helpers              */
/* -------------------------------------------------------------------------- */

export interface LandmarkVisualStyle {
  roof: string;
  wingRoof: string;
  accent: string;
  courtyard: string;
}

// Unified Stitch cartographic landmark palette by architectural type:
// Differentiates palaces, cathedrals, academies, libraries, markets, harbors & taverns
// while preserving crisp vintage copperplate luminance harmony.
const LANDMARK_CATEGORY_FALLBACK_STYLE: Record<CityLandmarkCategory, LandmarkVisualStyle> = {
  palace: {
    roof: '#a63d2d',
    wingRoof: '#b85d43',
    accent: '#7d2b1e',
    courtyard: '#efe5cf',
  },
  alchemy_guild: {
    roof: '#6d5b7b',
    wingRoof: '#847292',
    accent: '#4d3e59',
    courtyard: '#e9e3e8',
  },
  adventurer_guild: {
    roof: '#b36b43',
    wingRoof: '#c27e58',
    accent: '#7c4729',
    courtyard: '#ede2cb',
  },
  inn: {
    roof: '#9e5338',
    wingRoof: '#b0664a',
    accent: '#713a26',
    courtyard: '#ede3ce',
  },
  tavern: {
    roof: '#9e5338',
    wingRoof: '#b0664a',
    accent: '#713a26',
    courtyard: '#ece0c9',
  },
  cathedral: {
    roof: '#6d5b7b',
    wingRoof: '#827090',
    accent: '#4e3f5a',
    courtyard: '#eae4e0',
  },
  academy: {
    roof: '#3b6e8c',
    wingRoof: '#5283a0',
    accent: '#295069',
    courtyard: '#e5ecef',
  },
  market: {
    roof: '#c4832e',
    wingRoof: '#d19645',
    accent: '#8d5b1c',
    courtyard: '#f0e6cc',
  },
  smith: {
    roof: '#7d5a4f',
    wingRoof: '#906c60',
    accent: '#593e36',
    courtyard: '#e6dbd0',
  },
  library: {
    roof: '#8c6d3f',
    wingRoof: '#a18253',
    accent: '#644c2b',
    courtyard: '#ede6d5',
  },
  harbor: {
    roof: '#2f6673',
    wingRoof: '#467d8a',
    accent: '#1f4953',
    courtyard: '#e2e9eb',
  },
  black_market: {
    roof: '#6e5e58',
    wingRoof: '#80706a',
    accent: '#4d403c',
    courtyard: '#e2dad3',
  },
  guardhouse: {
    roof: '#7c6f5e',
    wingRoof: '#8f8271',
    accent: '#564c3f',
    courtyard: '#e7e0cf',
  },
  hospital: {
    roof: '#5f856b',
    wingRoof: '#749a80',
    accent: '#40604a',
    courtyard: '#e9efe6',
  },
  station: {
    roof: '#5d7380',
    wingRoof: '#728895',
    accent: '#41525c',
    courtyard: '#e4eaed',
  },
  custom: {
    roof: '#b87a52',
    wingRoof: '#c78e67',
    accent: '#825233',
    courtyard: '#ece2cc',
  },
};

export function resolveLandmarkColors(
  lm: RenderedCityLandmark,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): LandmarkVisualStyle {
  const base = LANDMARK_CATEGORY_FALLBACK_STYLE[lm.category] ?? LANDMARK_CATEGORY_FALLBACK_STYLE.custom;
  const rawAccent = safeColor(lm.accentColor, base.accent);
  const rawRoof = safeColor(lm.roofColor, base.roof);

  if (palette.isUnderworld || theme.isDark) {
    return {
      roof: blendHexColors(base.roof, '#2e3644', 0.36),
      wingRoof: blendHexColors(base.wingRoof, '#28303d', 0.42),
      accent: blendHexColors(rawAccent, '#e5a93c', 0.45),
      courtyard: palette.landmarkCourtyardFill,
    };
  }
  if (theme.id === 'tracing-overlay') {
    return {
      roof: enforceCopperplateLightLuminance(blendHexColors(rawRoof, '#e4dfd6', 0.65), '#ded8ce', 0.55),
      wingRoof: enforceCopperplateLightLuminance(blendHexColors(base.wingRoof, '#e6e2da', 0.68), '#e2ddd4', 0.55),
      accent: enforceCopperplateLightLuminance(rawAccent, '#7c6e5d', 0.22),
      courtyard: palette.landmarkCourtyardFill,
    };
  }
  // Light cartographic themes (`parchment-fantasy`, `modern-atlas`):
  // Harmonize (do NOT discard!) custom/parsed landmark hues with Stitch architectural category tones.
  const hasCustomRoof = Boolean(lm.roofColor && lm.roofColor.trim());
  const hasCustomAccent = Boolean(lm.accentColor && lm.accentColor.trim());
  const roofMix = hasCustomRoof ? blendHexColors(base.roof, rawRoof, 0.45) : base.roof;
  const accentMix = hasCustomAccent ? blendHexColors(base.accent, rawAccent, 0.45) : base.accent;
  const roof = enforceCopperplateLightLuminance(roofMix, base.roof, 0.24);
  const wingRoof = enforceCopperplateLightLuminance(
    hasCustomRoof ? blendHexColors(base.wingRoof, roof, 0.42) : base.wingRoof,
    base.wingRoof,
    0.26,
  );
  return {
    roof,
    wingRoof,
    accent: enforceCopperplateLightLuminance(accentMix, base.accent, 0.16),
    courtyard: theme.id === 'modern-atlas' ? '#edf2f7' : base.courtyard,
  };
}

/**
 * Derives 2.5D pitched roof lit/shaded facets for landmarks while keeping BOTH
 * sunlit NW and shaded SE facets in light vintage copperplate limestone/terracotta
 * (`L >= 0.35`) on light themes so monumental landmarks never read as dark blocks.
 */
export function deriveLandmarkPitchedShades(
  baseHex: string,
  themeId: ThemeTokens['id'],
  isUnderworld: boolean,
): PitchedRoofShadingColors {
  const raw = derivePitchedRoofColors(baseHex, themeId, isUnderworld);
  if (isUnderworld || themeId === 'dark-tactical' || themeId === 'tracing-overlay') {
    return raw;
  }
  const lit = enforceCopperplateLightLuminance(raw.lit, '#d8c8ae', 0.45);
  const shaded = enforceCopperplateLightLuminance(
    blendHexColors(baseHex, raw.shaded, 0.32),
    '#bfa88a',
    0.355,
  );
  return {
    base: raw.base,
    lit,
    shaded,
    crest: raw.crest,
  };
}

export function landmarkSizeOrder(size: CityLandmarkSize): number {
  if (size === 'monumental') return 4;
  if (size === 'large') return 3;
  if (size === 'medium') return 2;
  return 1;
}

export function landmarkShadowOffset(size: CityLandmarkSize, unitScale = 1): [number, number] {
  const s = Math.max(0.55, unitScale);
  if (size === 'monumental') return [7.0 * s, 7.8 * s];
  if (size === 'large') return [5.5 * s, 6.2 * s];
  if (size === 'medium') return [4.2 * s, 4.8 * s];
  return [3.2 * s, 3.6 * s];
}

export function resolveLandmarkCenter(lm: RenderedCityLandmark): Vec2 {
  if (
    Array.isArray(lm.position) &&
    Number.isFinite(lm.position[0]) &&
    Number.isFinite(lm.position[1])
  ) {
    return [lm.position[0], lm.position[1]];
  }
  return computePolygonCentroid(lm.footprint);
}

/* -------------------------------------------------------------------------- */
/* Upright Curved Street Name Placement (Shared Canvas 2D + Headless SVG)     */
/* -------------------------------------------------------------------------- */


export function drawMarketStallsCanvas(
  ctx: CanvasRenderingContext2D,
  stalls: readonly StreetMarketStall[],
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  scaleComp: number,
  clipBounds?: BBox,
  viewportScale = 1,
): void {
  if (stalls.length === 0) return;
  const safeZoom = Math.max(0.25, Number.isFinite(viewportScale) ? viewportScale : 1);
  const lod = resolveStreetZoomLod(safeZoom);
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  for (let i = 0; i < stalls.length; i += 1) {
    const st = stalls[i];
    if (clipBounds && !isPointNearClip(st.center, clipBounds, 12)) continue;
    const sw = Math.max(0.55, st.width);
    const sh = Math.max(0.4, st.height);
    const hw = sw * 0.5;
    const hh = sh * 0.5;
    const awning = resolveMutedAwningColor(st.awningColor, theme, palette.isUnderworld);
    const shX = Math.min(1.1, sw * 0.16);
    const shY = Math.min(1.25, sh * 0.22);

    ctx.save();
    ctx.translate(st.center[0], st.center[1]);
    ctx.rotate(st.angle);

    // Soft translucent SE stall shadow
    ctx.fillStyle = palette.buildingShadow;
    ctx.fillRect(-hw + shX, -hh + shY, sw, sh);

    // Restrained warm awning base fill
    ctx.fillStyle = awning;
    ctx.fillRect(-hw, -hh, sw, sh);

    // Delicate linen stripes visible at mid/close zoom (restrained, never circus-bright)
    if (!lod.isMacroOverview || sw * safeZoom >= 3.5) {
      const stripeCount = sw >= 4.2 ? 5 : 3;
      const stripeW = sw / stripeCount;
      ctx.fillStyle = palette.stallStripeAlt;
      ctx.globalAlpha = lod.isMacroOverview ? 0.45 : 0.72;
      for (let k = 1; k < stripeCount; k += 2) {
        ctx.fillRect(-hw + k * stripeW, -hh, stripeW, sh);
      }
      ctx.globalAlpha = 1;
    }

    // Subtle shaded SE half on pitched tent awning
    ctx.fillStyle = 'rgba(64, 48, 34, 0.12)';
    ctx.fillRect(-hw, 0, sw, hh);

    // Ultra-fine sepia canopy outline only from LOD 2 upward (borderless silkiness at LOD 1!)
    if (!lod.isMacroOverview) {
      const borderW = Math.min(
        Math.min(sw, sh) * 0.14,
        clampVal((0.46 * scaleComp) / Math.max(1, safeZoom * 0.8), 0.05, 0.34),
      );
      ctx.strokeStyle = palette.stallStroke;
      ctx.globalAlpha = 0.58 * lod.hairlineAlpha;
      ctx.lineWidth = borderW;
      ctx.strokeRect(-hw, -hh, sw, sh);
      ctx.globalAlpha = 1;

      if (lod.isStreetLevel && sw * safeZoom >= 3.6) {
        ctx.strokeStyle = 'rgba(252, 245, 228, 0.48)';
        ctx.lineWidth = Math.max(0.05, borderW * 0.75);
        ctx.beginPath();
        ctx.moveTo(-hw + sw * 0.12, 0);
        ctx.lineTo(hw - sw * 0.12, 0);
        ctx.stroke();
      }
    }

    ctx.restore();
  }

  ctx.restore();
}

export function drawTreesCanvas(
  ctx: CanvasRenderingContext2D,
  trees: readonly StreetTreeDot[],
  palette: StreetLayoutPalette,
  scaleComp: number,
  clipBounds?: BBox,
  unitScale = 1,
  viewportScale = 1,
): void {
  if (trees.length === 0) return;
  const safeZoom = Math.max(0.25, Number.isFinite(viewportScale) ? viewportScale : 1);
  const lod = resolveStreetZoomLod(safeZoom);
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const visible: Array<{ tree: StreetTreeDot; geom: ReturnType<typeof computeTreeCanopyLobes> }> = [];
  for (let i = 0; i < trees.length; i += 1) {
    const t = trees[i];
    if (clipBounds && !isPointNearClip(t.position, clipBounds, 18)) continue;
    visible.push({
      tree: t,
      geom: computeTreeCanopyLobes(t.position[0], t.position[1], t.radius, i, t.kind),
    });
  }
  if (visible.length === 0) {
    ctx.restore();
    return;
  }

  // Pass 1: Chunked soft SE cast ground shadows across overlapping Poisson clusters
  ctx.fillStyle = palette.treeShadow;
  ctx.beginPath();
  let tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    const sx = tree.position[0] + geom.shadowDx;
    const sy = tree.position[1] + geom.shadowDy;
    for (let li = 0; li < geom.lobes.length; li += 1) {
      const lobe = geom.lobes[li];
      const lx = sx + lobe.dx;
      const ly = sy + lobe.dy;
      ctx.moveTo(lx + lobe.r, ly);
      ctx.arc(lx, ly, lobe.r, 0, Math.PI * 2);
    }
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.fill('nonzero');
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.fill('nonzero');

  // Pass 2: Chunked soft muted sage-olive watercolor wash merging overlapping canopies cleanly
  ctx.fillStyle = palette.treeCanopyMid;
  ctx.beginPath();
  tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    if (tree.kind === 'avenue') continue;
    const [tx, ty] = tree.position;
    for (let li = 0; li < geom.lobes.length; li += 1) {
      const lobe = geom.lobes[li];
      const lx = tx + lobe.dx;
      const ly = ty + lobe.dy;
      ctx.moveTo(lx + lobe.r * 1.04, ly);
      ctx.arc(lx, ly, lobe.r * 1.04, 0, Math.PI * 2);
    }
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.fill('nonzero');
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.fill('nonzero');

  ctx.fillStyle = palette.treeAvenueFill;
  ctx.beginPath();
  tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    if (tree.kind !== 'avenue') continue;
    const [tx, ty] = tree.position;
    for (let li = 0; li < geom.lobes.length; li += 1) {
      const lobe = geom.lobes[li];
      const lx = tx + lobe.dx;
      const ly = ty + lobe.dy;
      ctx.moveTo(lx + lobe.r * 1.02, ly);
      ctx.arc(lx, ly, lobe.r * 1.02, 0, Math.PI * 2);
    }
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.fill('nonzero');
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.fill('nonzero');

  // Pass 3: Soft shaded SE moss depth wash (merged inside clusters, zero harsh marble rings!)
  ctx.fillStyle = palette.treeCanopyDark;
  ctx.beginPath();
  tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    const [tx, ty] = tree.position;
    for (let li = 0; li < geom.lobes.length; li += 1) {
      const lobe = geom.lobes[li];
      if (lobe.tone !== 'dark') continue;
      const lx = tx + lobe.dx;
      const ly = ty + lobe.dy;
      ctx.moveTo(lx + lobe.r * 0.88, ly);
      ctx.arc(lx, ly, lobe.r * 0.88, 0, Math.PI * 2);
    }
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.fill('nonzero');
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.fill('nonzero');

  // Pass 4: Gentle NW sunlit sage highlight wash
  ctx.fillStyle = palette.treeCanopyLight;
  ctx.beginPath();
  tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    const [tx, ty] = tree.position;
    for (let li = 0; li < geom.lobes.length; li += 1) {
      const lobe = geom.lobes[li];
      if (lobe.tone !== 'light') continue;
      const lx = tx + lobe.dx;
      const ly = ty + lobe.dy;
      ctx.moveTo(lx + lobe.r * 0.82, ly);
      ctx.arc(lx, ly, lobe.r * 0.82, 0, Math.PI * 2);
    }
    const hx = tx + geom.highlightDx;
    const hy = ty + geom.highlightDy;
    ctx.moveTo(hx + geom.highlightR, hy);
    ctx.arc(hx, hy, geom.highlightR, 0, Math.PI * 2);
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.fill('nonzero');
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.fill('nonzero');

  // Pass 5: Delicate darker moss ink edge on outer canopies (whisper-thin; fades smoothly in LOD 2-3)
  const mossOutlineAlpha = lod.isMacroOverview ? 0.24 : 0.32 + 0.14 * lod.hairlineAlpha;
  const mossStrokeW = lod.isMacroOverview
    ? Math.max(0.14, 0.34 * Math.min(unitScale, scaleComp))
    : clampVal(0.45 / safeZoom, 0.05, 0.32);
  ctx.strokeStyle = palette.treeStroke;
  ctx.globalAlpha = mossOutlineAlpha;
  ctx.lineWidth = mossStrokeW;
  ctx.beginPath();
  tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    const { tree } = visible[i];
    const [tx, ty] = tree.position;
    const r = Math.max(0.55, tree.radius * 0.98);
    ctx.moveTo(tx + r, ty);
    ctx.arc(tx, ty, r, 0, Math.PI * 2);
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.stroke();
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.stroke();
  ctx.globalAlpha = 1;

  ctx.restore();
}


interface ArticulatedLandmarkVolume {
  poly: Vec2[];
  tone: 'main' | 'wing' | 'dome';
  isPrimary?: boolean;
  isOctagon?: boolean;
  planTag?: string;
  ridgeAngle?: number;
  ribs?: Array<[Vec2, Vec2]>;
}

interface ArticulatedLandmarkGarden {
  poly: Vec2[];
  kind: 'stone' | 'garden' | 'water';
  dashed?: boolean;
  planTag?: string;
  crossPaths?: Array<[Vec2, Vec2]>;
}

interface ArticulatedLandmarkAwning {
  poly: Vec2[];
  stripePoly: Vec2[];
  fill: string;
}

interface ArticulatedLandmarkLine {
  a: Vec2;
  b: Vec2;
  weight: number;
  color: string;
  opacity?: number;
}

interface ArticulatedLandmarkCircle {
  pos: Vec2;
  r: number;
  fill: string;
  stroke: string;
  strokeWeight: number;
  ribs?: number;
  cross?: boolean;
  innerRingFill?: string;
}

interface ArticulatedLandmarkPlan {
  plinthPoly: Vec2[] | null;
  gardens: ArticulatedLandmarkGarden[];
  volumes: ArticulatedLandmarkVolume[];
  awnings: ArticulatedLandmarkAwning[];
  lines: ArticulatedLandmarkLine[];
  circles: ArticulatedLandmarkCircle[];
}

/**
 * Decomposes any landmark bounding footprint (`lm.footprint`) into an articulated,
 * multi-wing, 2.5D pitched-roof copperplate architectural plan (Latin-cross cathedral,
 * H-plan palace with parterre forecourt, 4-wing hollow cloister quadrangle for academy &
 * library, colonnaded market halls, octagonal alchemy rotunda, U-wing guildhall, fortified
 * keep, twin harbor warehouses, Greek-cross hospital, L-wing inn/smith, etc.) — ZERO
 * monolithic solid-bordered rectangular sticker boxes! Shared 1:1 between Canvas 2D & SVG.
 */
export function buildArticulatedLandmarkPlan(
  lm: RenderedCityLandmark,
  colors: LandmarkVisualStyle,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): ArticulatedLandmarkPlan {
  const empty: ArticulatedLandmarkPlan = {
    plinthPoly: null,
    gardens: [],
    volumes: [],
    awnings: [],
    lines: [],
    circles: [],
  };
  if (lm.footprint.length < 3) return empty;

  const [cx, cy] = computePolygonCentroid(lm.footprint);
  const angle = findLongestEdgeAngle(lm.footprint);
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);

  // Measure true rotated local extents so rotated footprints fit without distortion
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < lm.footprint.length; i += 1) {
    const dx = lm.footprint[i][0] - cx;
    const dy = lm.footprint[i][1] - cy;
    const u = dx * cosA + dy * sinA;
    const v = -dx * sinA + dy * cosA;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const halfL = Math.max(3.2, (maxU - minU) * 0.5);
  const halfS = Math.max(2.6, (maxV - minV) * 0.5);
  const minSpan = Math.min(halfL, halfS);
  const isDark = palette.isUnderworld || theme.isDark;
  const bStroke = safeColor(isDark ? colors.accent : palette.buildingStroke, '#5c4530');
  const yStroke = safeColor(palette.landmarkCourtyardStroke, '#7a6247');
  const domeStone = isDark ? '#5a5364' : '#ddd0b4';
  const lanternStone = isDark ? '#70687a' : '#ebe1ca';
  const crossAngle = angle + Math.PI * 0.5;

  const toW = (u: number, v: number): Vec2 => [
    cx + u * cosA - v * sinA,
    cy + u * sinA + v * cosA,
  ];
  const rect = (u0: number, v0: number, u1: number, v1: number): Vec2[] => [
    toW(u0 * halfL, v0 * halfS),
    toW(u1 * halfL, v0 * halfS),
    toW(u1 * halfL, v1 * halfS),
    toW(u0 * halfL, v1 * halfS),
  ];
  const regularPoly = (cu: number, cv: number, rx: number, ry: number, sides: number): Vec2[] => {
    const out: Vec2[] = [];
    for (let k = 0; k < sides; k += 1) {
      const th = (k / sides) * Math.PI * 2 + Math.PI / sides;
      out.push(toW(cu * halfL + Math.cos(th) * rx, cv * halfS + Math.sin(th) * ry));
    }
    return out;
  };
  const radialRibs = (cu: number, cv: number, rx: number, ry: number, count: number): Array<[Vec2, Vec2]> => {
    const out: Array<[Vec2, Vec2]> = [];
    for (let k = 0; k < count; k += 1) {
      const th = (k / count) * Math.PI;
      out.push([
        toW(cu * halfL + Math.cos(th) * rx, cv * halfS + Math.sin(th) * ry),
        toW(cu * halfL - Math.cos(th) * rx, cv * halfS - Math.sin(th) * ry),
      ]);
    }
    return out;
  };

  const gardens: ArticulatedLandmarkGarden[] = [];
  const volumes: ArticulatedLandmarkVolume[] = [];
  const awnings: ArticulatedLandmarkAwning[] = [];
  const lines: ArticulatedLandmarkLine[] = [];
  const circles: ArticulatedLandmarkCircle[] = [];
  // Do NOT paint an opaque rectangular plinth box on top of articulated `lm.wings`!
  // Let compound wings, courtyards & sculpted footprints read cleanly without green/beige box framing.
  let plinthPoly: Vec2[] | null = null;

  switch (lm.category) {
    case 'palace': {
      // H-plan grand palace: recessed north parterre forecourt, central hipped audience hall
      // with ribbed cupola, twin projecting east/west pavilions, front colonnade & ceremonial stairs!
      gardens.push({
        poly: rect(-0.92, -0.96, 0.92, -0.24),
        kind: 'stone',
        planTag: 'palace-forecourt',
      });
      gardens.push({
        poly: rect(-0.54, -0.88, -0.14, -0.36),
        kind: 'garden',
        crossPaths: [
          [toW(-0.34 * halfL, -0.88 * halfS), toW(-0.34 * halfL, -0.36 * halfS)],
          [toW(-0.54 * halfL, -0.62 * halfS), toW(-0.14 * halfL, -0.62 * halfS)],
        ],
      });
      gardens.push({
        poly: rect(0.14, -0.88, 0.54, -0.36),
        kind: 'garden',
        crossPaths: [
          [toW(0.34 * halfL, -0.88 * halfS), toW(0.34 * halfL, -0.36 * halfS)],
          [toW(0.14 * halfL, -0.62 * halfS), toW(0.54 * halfL, -0.62 * halfS)],
        ],
      });
      // Twin projecting east & west wing pavilions
      volumes.push(
        { poly: rect(-0.98, -0.84, -0.62, 0.78), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.62, -0.84, 0.98, 0.78), tone: 'wing', ridgeAngle: crossAngle },
        // Grand central royal audience hall
        { poly: rect(-0.64, -0.22, 0.64, 0.66), tone: 'main', isPrimary: true, ridgeAngle: angle },
      );
      // Central forecourt fountain basin + ribbed imperial cupola lantern
      circles.push({
        pos: toW(0, -0.62 * halfS),
        r: Math.max(1.1, minSpan * 0.14),
        fill: safeColor(palette.waterFill, '#8ea8b5'),
        stroke: yStroke,
        strokeWeight: 0.65,
      });
      circles.push({
        pos: toW(0, 0.22 * halfS),
        r: Math.max(2.0, minSpan * 0.34),
        fill: domeStone,
        stroke: bStroke,
        strokeWeight: 0.85,
        ribs: 4,
        innerRingFill: lanternStone,
      });
      // Ceremonial south entrance stair steps & colonnade column capitals
      for (let st = 0; st < 3; st += 1) {
        const sv = 0.74 + st * 0.085;
        lines.push({
          a: toW(-0.38 * halfL, sv * halfS),
          b: toW(0.38 * halfL, sv * halfS),
          weight: 0.52,
          color: bStroke,
        });
      }
      for (let col = -3; col <= 3; col += 1) {
        circles.push({
          pos: toW(col * 0.14 * halfL, 0.68 * halfS),
          r: Math.max(0.34, minSpan * 0.05),
          fill: colors.wingRoof,
          stroke: bStroke,
          strokeWeight: 0.45,
        });
      }
      break;
    }

    case 'cathedral': {
      // Genuine sculpted Latin-cross cathedral: NO bounding rectangle box!
      plinthPoly = null;
      // Western paved parvis forecourt
      gardens.push({ poly: rect(-1.08, -0.66, -0.76, 0.66), kind: 'stone' });
      // Semicircular vaulted eastern apse
      const apseR = Math.max(1.6, halfS * 0.38);
      const apsePoly: Vec2[] = [];
      for (let k = 0; k <= 8; k += 1) {
        const th = -Math.PI * 0.5 + (k / 8) * Math.PI;
        apsePoly.push(toW(0.72 * halfL + Math.cos(th) * apseR, Math.sin(th) * apseR));
      }
      volumes.push(
        // Eastern choir apse
        { poly: apsePoly, tone: 'wing', ridgeAngle: angle },
        // Protruding N-S transept arms
        {
          poly: rect(-0.22, -0.98, 0.24, 0.98),
          tone: 'wing',
          planTag: 'cathedral-transept',
          ridgeAngle: crossAngle,
        },
        // Primary long E-W nave hall
        { poly: rect(-0.78, -0.38, 0.74, 0.38), tone: 'main', isPrimary: true, ridgeAngle: angle },
        // Twin western square bell towers
        { poly: rect(-0.92, -0.64, -0.62, -0.26), tone: 'wing', ridgeAngle: angle },
        { poly: rect(-0.92, 0.26, -0.62, 0.64), tone: 'wing', ridgeAngle: angle },
      );
      // Flying buttress piers flanking the nave
      for (const bx of [-0.54, -0.36, 0.38, 0.56]) {
        lines.push(
          { a: toW(bx * halfL, -0.38 * halfS), b: toW(bx * halfL, -0.58 * halfS), weight: 0.75, color: bStroke },
          { a: toW(bx * halfL, 0.38 * halfS), b: toW(bx * halfL, 0.58 * halfS), weight: 0.75, color: bStroke },
        );
      }
      // Octagonal ribbed crossing lantern dome + engraved cross
      circles.push({
        pos: toW(0.01 * halfL, 0),
        r: Math.max(1.8, minSpan * 0.3),
        fill: isDark ? '#665f70' : '#d8c9a4',
        stroke: bStroke,
        strokeWeight: 0.95,
        cross: true,
      });
      break;
    }

    case 'academy':
    case 'library': {
      // True 4-wing hollow cloistered quadrangle wrapping an open central courtyard!
      const isAcademy = lm.category === 'academy';
      const wThickU = 0.28;
      const wThickV = 0.30;
      gardens.push({
        poly: rect(-1 + wThickU, -1 + wThickV, 1 - wThickU, 1 - wThickV),
        kind: isAcademy ? 'garden' : 'stone',
        planTag: 'quadrangle',
        crossPaths: [
          [toW((-1 + wThickU) * halfL, 0), toW((1 - wThickU) * halfL, 0)],
          [toW(0, (-1 + wThickV) * halfS), toW(0, (1 - wThickV) * halfS)],
        ],
      });
      // 4 distinct articulated pitched-roof cloister wings (N, S, W, E)
      volumes.push(
        { poly: rect(-0.98, -0.98, 0.98, -0.98 + wThickV), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.98, 0.98 - wThickV, 0.98, 0.98), tone: 'main', ridgeAngle: angle },
        { poly: rect(-0.98, -0.98 + wThickV * 0.85, -0.98 + wThickU, 0.98 - wThickV * 0.85), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.98 - wThickU, -0.98 + wThickV * 0.85, 0.98, 0.98 - wThickV * 0.85), tone: 'wing', ridgeAngle: crossAngle },
      );
      if (isAcademy) {
        // Stepped octagonal astronomical observatory tower on NE wing corner
        const obsR = Math.max(1.7, minSpan * 0.27);
        volumes.push({
          poly: regularPoly(0.76, -0.72, obsR, obsR, 8),
          tone: 'dome',
          isOctagon: true,
          ribs: radialRibs(0.76, -0.72, obsR, obsR, 4),
        });
      } else {
        // Grand domed central reading rotunda set atop the north wing + entrance steps
        const rotR = Math.max(1.8, minSpan * 0.28);
        circles.push({
          pos: toW(0, (-0.98 + wThickV * 0.5) * halfS),
          r: rotR,
          fill: domeStone,
          stroke: bStroke,
          strokeWeight: 0.85,
          ribs: 4,
          innerRingFill: lanternStone,
        });
        // Small central courtyard fountain/sundial
        circles.push({
          pos: toW(0, 0),
          r: Math.max(0.9, minSpan * 0.11),
          fill: safeColor(palette.waterFill, '#8ea8b5'),
          stroke: yStroke,
          strokeWeight: 0.55,
        });
      }
      break;
    }

    case 'market': {
      // Open stone market plaza framed by L-shaped colonnaded market hall arcades + structured striped awnings!
      gardens.push({
        poly: rect(-0.96, -0.94, 0.96, 0.94),
        kind: 'stone',
        planTag: 'market-plaza',
      });
      // L-shaped covered colonnaded market hall wings along North & West edges
      volumes.push(
        { poly: rect(-0.96, -0.94, 0.96, -0.62), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, -0.64, -0.66, 0.92), tone: 'wing', ridgeAngle: crossAngle },
      );
      // Structured rows of restrained copperplate striped awning stalls
      const stripeColors = ['#c79a7c', '#cbb086', '#a8b39e', '#c29e82'];
      const cols = 3;
      const uStart = -0.50;
      const uSpan = 1.36 / cols;
      for (let row = 0; row < 2; row += 1) {
        const v0 = row === 0 ? -0.44 : 0.34;
        const v1 = row === 0 ? -0.10 : 0.68;
        for (let c = 0; c < cols; c += 1) {
          const su0 = uStart + c * uSpan;
          const su1 = su0 + uSpan * 0.80;
          const sc = stripeColors[(c + row) % stripeColors.length];
          awnings.push({
            poly: rect(su0, v0, su1, v1),
            stripePoly: rect(su0 + (su1 - su0) * 0.34, v0, su0 + (su1 - su0) * 0.66, v1),
            fill: sc,
          });
        }
      }
      // Central stone fountain basin
      circles.push({
        pos: toW(0.18 * halfL, 0.12 * halfS),
        r: Math.max(1.2, minSpan * 0.16),
        fill: safeColor(palette.waterFill, '#8ea8b5'),
        stroke: yStroke,
        strokeWeight: 0.7,
      });
      break;
    }

    case 'alchemy_guild': {
      // Central octagonal observatory rotunda + twin pitched flanking laboratory wings wrapping open herb court!
      plinthPoly = null;
      gardens.push({ poly: rect(-0.88, -0.78, 0.88, 0.78), kind: 'garden' });
      const hexR = Math.max(2.2, minSpan * 0.46);
      volumes.push(
        { poly: rect(-0.96, -0.62, -0.42, 0.62), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.42, -0.62, 0.96, 0.62), tone: 'wing', ridgeAngle: crossAngle },
        {
          poly: regularPoly(0, 0, hexR, hexR, 8),
          tone: 'main',
          isPrimary: true,
          planTag: 'alchemy-hex',
          isOctagon: true,
          ribs: radialRibs(0, 0, hexR, hexR, 4),
        },
      );
      circles.push({
        pos: toW(0, 0),
        r: Math.max(0.95, hexR * 0.36),
        fill: lanternStone,
        stroke: bStroke,
        strokeWeight: 0.65,
      });
      break;
    }

    case 'adventurer_guild': {
      // 3-wing U-shaped pitched timber-and-stone guildhall framing an open cobbled muster yard!
      gardens.push({
        poly: rect(-0.52, -0.22, 0.52, 0.94),
        kind: 'stone',
        planTag: 'guild-yard',
      });
      volumes.push(
        { poly: rect(-0.96, -0.94, 0.96, -0.24), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, -0.26, -0.52, 0.90), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.52, -0.26, 0.96, 0.90), tone: 'wing', ridgeAngle: crossAngle },
      );
      break;
    }

    case 'guardhouse': {
      // 4-wing fortified courtyard keep wrapping an open parade square + 4 round stone corner turrets!
      const wallT = 0.30;
      gardens.push({ poly: rect(-1 + wallT, -1 + wallT, 1 - wallT, 1 - wallT), kind: 'stone' });
      volumes.push(
        { poly: rect(-0.94, -0.94, 0.94, -0.94 + wallT), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.94, 0.94 - wallT, 0.94, 0.94), tone: 'main', ridgeAngle: angle },
        { poly: rect(-0.94, -0.68, -0.94 + wallT, 0.68), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.94 - wallT, -0.68, 0.94, 0.68), tone: 'wing', ridgeAngle: crossAngle },
      );
      const tr = Math.max(1.3, minSpan * 0.24);
      for (const sx of [-0.88, 0.88] as const) {
        for (const sy of [-0.88, 0.88] as const) {
          circles.push({
            pos: toW(sx * halfL, sy * halfS),
            r: tr,
            fill: colors.wingRoof,
            stroke: safeColor(palette.towerStroke, bStroke),
            strokeWeight: 0.9,
            innerRingFill: domeStone,
          });
        }
      }
      break;
    }

    case 'smith': {
      // L-shaped pitched forge hall + recessed open anvil/coal yard + square chimney furnace tower!
      gardens.push({ poly: rect(-0.18, 0.04, 0.92, 0.92), kind: 'stone' });
      volumes.push(
        { poly: rect(-0.96, -0.92, 0.94, 0.06), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, 0.04, -0.18, 0.92), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.42, -0.78, 0.84, -0.22), tone: 'dome', ridgeAngle: angle },
      );
      circles.push({
        pos: toW(0.63 * halfL, -0.50 * halfS),
        r: Math.max(1.0, minSpan * 0.16),
        fill: '#c8a07e',
        stroke: bStroke,
        strokeWeight: 0.75,
      });
      break;
    }

    case 'harbor': {
      // Twin parallel gabled stone waterfront warehouses separated by a cobbled cart alley + crane arm!
      gardens.push({ poly: rect(-0.96, -0.18, 0.96, 0.18), kind: 'stone' });
      volumes.push(
        { poly: rect(-0.96, -0.92, 0.94, -0.18), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, 0.18, 0.82, 0.92), tone: 'wing', ridgeAngle: angle },
      );
      lines.push({
        a: toW(0.62 * halfL, 0.56 * halfS),
        b: toW(0.94 * halfL, 0.86 * halfS),
        weight: 1.05,
        color: safeColor(palette.pierStroke, bStroke),
      });
      break;
    }

    case 'hospital': {
      // Sculpted Greek-cross sanctuary pavilion set inside a serene muted-sage cloister garden!
      gardens.push({ poly: rect(-0.94, -0.94, 0.94, 0.94), kind: 'garden' });
      volumes.push(
        { poly: rect(-0.34, -0.92, 0.34, 0.92), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(-0.92, -0.34, 0.92, 0.34), tone: 'main', isPrimary: true, ridgeAngle: angle },
      );
      circles.push({
        pos: toW(0, 0),
        r: Math.max(1.3, minSpan * 0.22),
        fill: domeStone,
        stroke: bStroke,
        strokeWeight: 0.75,
        cross: true,
      });
      break;
    }

    case 'station': {
      // Grand hipped front concourse headhouse + twin parallel vaulted train sheds with truss ribs!
      volumes.push(
        { poly: rect(-0.96, -0.90, -0.50, 0.90), tone: 'main', isPrimary: true, ridgeAngle: crossAngle },
        { poly: rect(-0.50, -0.82, 0.96, -0.06), tone: 'wing', ridgeAngle: angle },
        { poly: rect(-0.50, 0.06, 0.96, 0.82), tone: 'wing', ridgeAngle: angle },
      );
      for (let t = -0.34; t <= 0.86; t += 0.24) {
        lines.push(
          { a: toW(t * halfL, -0.80 * halfS), b: toW(t * halfL, -0.08 * halfS), weight: 0.62, color: bStroke, opacity: 0.55 },
          { a: toW(t * halfL, 0.08 * halfS), b: toW(t * halfL, 0.80 * halfS), weight: 0.62, color: bStroke, opacity: 0.55 },
        );
      }
      break;
    }

    case 'black_market': {
      // Crooked staggered 3-wing warren surrounding a dashed-rim sunken covert court!
      gardens.push({
        poly: rect(-0.46, -0.36, 0.52, 0.44),
        kind: 'stone',
        dashed: true,
      });
      volumes.push(
        { poly: rect(-0.96, -0.92, 0.84, -0.36), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, -0.38, -0.46, 0.90), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(-0.42, 0.44, 0.96, 0.92), tone: 'wing', ridgeAngle: angle },
      );
      break;
    }

    default: {
      // inn, tavern, custom: articulated L-wing / U-wing pitched inn & carriage courtyard!
      gardens.push({ poly: rect(-0.14, 0.04, 0.94, 0.92), kind: 'stone' });
      volumes.push(
        { poly: rect(-0.96, -0.92, 0.94, 0.08), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, 0.06, -0.14, 0.92), tone: 'wing', ridgeAngle: crossAngle },
      );
      if (lm.category === 'inn' || lm.category === 'tavern') {
        circles.push({
          pos: toW(0.42 * halfL, 0.48 * halfS),
          r: Math.max(0.95, minSpan * 0.14),
          fill: '#cab07a',
          stroke: bStroke,
          strokeWeight: 0.65,
        });
      }
      break;
    }
  }

  return { plinthPoly, gardens, volumes, awnings, lines, circles };
}

/**
 * Renders an articulated multi-wing copperplate landmark compound on Canvas 2D.
 */
export function drawArticulatedLandmarkCanvas(
  ctx: CanvasRenderingContext2D,
  lm: RenderedCityLandmark,
  colors: LandmarkVisualStyle,
  mainShades: PitchedRoofShadingColors,
  wingShades: PitchedRoofShadingColors,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  shX: number,
  shY: number,
  lmStrokeScale: number,
): void {
  const plan = buildArticulatedLandmarkPlan(lm, colors, palette, theme);
  const isDark = palette.isUnderworld || theme.isDark;
  const bStroke = isDark ? colors.accent : palette.buildingStroke;
  const fineHatch = isDark ? 'rgba(218, 198, 152, 0.22)' : 'rgba(78, 56, 36, 0.22)';
  const baseLineW = Math.max(
    0.3,
    (lm.size === 'monumental' ? 1.15 : lm.size === 'large' ? 0.95 : 0.8) * lmStrokeScale,
  );

  // 1. Soft stone precinct shadow (only when explicitly supplied, zero hard box border)
  if (plan.plinthPoly && plan.plinthPoly.length >= 3) {
    ctx.beginPath();
    tracePoly(ctx, plan.plinthPoly);
    ctx.fillStyle = colors.courtyard;
    ctx.globalAlpha = 0.72;
    ctx.fill('nonzero');
    ctx.globalAlpha = 1;
  }

  // 2. Open recessed cloister courtyards & organic sage parterre gardens (no rigid green-boxed frame!)
  for (let gi = 0; gi < plan.gardens.length; gi += 1) {
    const g = plan.gardens[gi];
    if (g.poly.length < 3) continue;
    ctx.beginPath();
    tracePoly(ctx, g.poly);
    ctx.fillStyle =
      g.kind === 'garden'
        ? isDark
          ? palette.treeCanopyDark
          : '#9aad7f'
        : g.kind === 'water'
          ? palette.waterFill
          : palette.landmarkCourtyardFill;
    ctx.globalAlpha = g.kind === 'garden' ? (isDark ? 0.52 : 0.44) : 1;
    ctx.fill('nonzero');
    ctx.globalAlpha = 1;

    if (g.dashed) {
      ctx.setLineDash([Math.max(1.2, 3.0 * lmStrokeScale), Math.max(1.0, 2.4 * lmStrokeScale)]);
      ctx.strokeStyle = colors.accent;
      ctx.lineWidth = Math.max(0.24, 0.65 * lmStrokeScale);
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (g.kind === 'stone') {
      ctx.strokeStyle = palette.landmarkCourtyardStroke;
      ctx.globalAlpha = 0.36;
      ctx.lineWidth = Math.max(0.2, 0.52 * lmStrokeScale);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    if (g.crossPaths && g.crossPaths.length > 0) {
      ctx.strokeStyle = isDark ? 'rgba(226, 232, 240, 0.25)' : '#dfd3be';
      ctx.lineWidth = Math.max(0.32, 0.9 * lmStrokeScale);
      ctx.beginPath();
      for (let pi = 0; pi < g.crossPaths.length; pi += 1) {
        ctx.moveTo(g.crossPaths[pi][0][0], g.crossPaths[pi][0][1]);
        ctx.lineTo(g.crossPaths[pi][1][0], g.crossPaths[pi][1][1]);
      }
      ctx.stroke();
    }

    // Organic ornamental shrub/tree clusters inside landmark gardens
    if (g.kind === 'garden') {
      const [gcx, gcy] = computePolygonCentroid(g.poly);
      const [bMinX, bMinY, bMaxX, bMaxY] = computePolygonBounds(g.poly);
      const span = Math.min(bMaxX - bMinX, bMaxY - bMinY);
      if (span > 4) {
        const sr = Math.max(0.85, Math.min(2.8, span * 0.14));
        ctx.fillStyle = palette.treeCanopyDark;
        ctx.globalAlpha = 0.56;
        ctx.beginPath();
        for (let si = 0; si < 4; si += 1) {
          const ang = gi * 1.1 + si * 1.57 + 0.45;
          const ox = gcx + Math.cos(ang) * span * 0.24;
          const oy = gcy + Math.sin(ang) * span * 0.24;
          ctx.moveTo(ox + sr, oy);
          ctx.arc(ox, oy, sr * (si % 2 === 0 ? 1 : 0.78), 0, Math.PI * 2);
        }
        ctx.fill('nonzero');
        ctx.globalAlpha = 1;
      }
    }
  }

  // 3. Restrained copperplate market awning stalls (when present inside market plaza)
  for (let ai = 0; ai < plan.awnings.length; ai += 1) {
    const aw = plan.awnings[ai];
    ctx.beginPath();
    tracePoly(ctx, aw.poly);
    ctx.fillStyle = aw.fill;
    ctx.fill('nonzero');
    ctx.beginPath();
    tracePoly(ctx, aw.stripePoly);
    ctx.fillStyle = 'rgba(255, 250, 238, 0.78)';
    ctx.fill('nonzero');
    ctx.beginPath();
    tracePoly(ctx, aw.poly);
    ctx.strokeStyle = palette.buildingStroke;
    ctx.lineWidth = Math.max(0.2, 0.5 * lmStrokeScale);
    ctx.stroke();
  }

  // 4. Articulated 2.5D pitched-roof architectural wing volumes (shadows -> NW lit -> SE shaded -> hatching -> ridge -> sepia pen!)
  const domeShades = deriveLandmarkPitchedShades(
    isDark ? '#5a5364' : '#d8cab0',
    theme.id,
    palette.isUnderworld,
  );
  for (let vi = 0; vi < plan.volumes.length; vi += 1) {
    const vol = plan.volumes[vi];
    if (vol.poly.length < 3) continue;
    const shades =
      vol.tone === 'main' ? mainShades : vol.tone === 'dome' ? domeShades : wingShades;
    const facets = computePitchedRoofFacets(vol.poly, vol.ridgeAngle);
    const vSh = vol.isPrimary ? 0.85 : 0.68;

    // Soft SE cast shadow onto courtyard/plinth
    ctx.beginPath();
    tracePolyOffset(ctx, vol.poly, shX * vSh, shY * vSh);
    ctx.fillStyle = palette.buildingShadow;
    ctx.fill('nonzero');

    // Sunlit NW roof slope
    ctx.beginPath();
    tracePoly(ctx, vol.poly);
    ctx.fillStyle = shades.lit;
    ctx.fill('nonzero');

    // Shaded SE pitched slope facet (strictly L >= 0.35 on light themes!)
    if (!vol.isOctagon && facets.shadedPoly && facets.shadedPoly.length >= 3) {
      ctx.beginPath();
      tracePoly(ctx, facets.shadedPoly);
      ctx.fillStyle = shades.shaded;
      ctx.fill('nonzero');
    }

    // Subtle sepia roof cross-hatching along SE slope
    if (!vol.isOctagon && facets.ridge && facets.shadedPoly) {
      const r0 = facets.ridge[0];
      const r1 = facets.ridge[1];
      const rdx = r1[0] - r0[0];
      const rdy = r1[1] - r0[1];
      const rLen = Math.hypot(rdx, rdy);
      if (rLen > 3.0) {
        const steps = Math.min(7, Math.max(2, Math.floor(rLen / 3.8)));
        const nx = -rdy / rLen;
        const ny = rdx / rLen;
        const seSign = nx + ny >= 0 ? 1 : -1;
        const maxHatch = Math.min(3.4, rLen * 0.24);
        ctx.strokeStyle = fineHatch;
        ctx.lineWidth = Math.max(0.18, 0.42 * lmStrokeScale);
        ctx.beginPath();
        for (let s = 1; s < steps; s += 1) {
          const t = s / steps;
          const hx = r0[0] + rdx * t;
          const hy = r0[1] + rdy * t;
          const hLen = clampHatchToPoly(hx, hy, nx * seSign, ny * seSign, maxHatch, vol.poly);
          if (hLen <= 0.15) continue;
          ctx.moveTo(hx, hy);
          ctx.lineTo(hx + nx * seSign * hLen, hy + ny * seSign * hLen);
        }
        ctx.stroke();
      }
    }

    // 4-slope hip corner creases + pale sunlit ridge crest
    if (!vol.isOctagon && facets.hipLines && facets.hipLines.length > 0) {
      ctx.strokeStyle = fineHatch;
      ctx.lineWidth = Math.max(0.18, 0.48 * lmStrokeScale);
      ctx.beginPath();
      for (let hi = 0; hi < facets.hipLines.length; hi += 1) {
        ctx.moveTo(facets.hipLines[hi][0][0], facets.hipLines[hi][0][1]);
        ctx.lineTo(facets.hipLines[hi][1][0], facets.hipLines[hi][1][1]);
      }
      ctx.stroke();
    }
    if (!vol.isOctagon && facets.ridge) {
      ctx.strokeStyle = shades.crest;
      ctx.lineWidth = Math.max(0.28, 0.85 * lmStrokeScale);
      ctx.beginPath();
      ctx.moveTo(facets.ridge[0][0], facets.ridge[0][1]);
      ctx.lineTo(facets.ridge[1][0], facets.ridge[1][1]);
      ctx.stroke();
    }
    if (vol.ribs && vol.ribs.length > 0) {
      ctx.strokeStyle = bStroke;
      ctx.globalAlpha = 0.65;
      ctx.lineWidth = Math.max(0.2, 0.48 * lmStrokeScale);
      ctx.beginPath();
      for (let ri = 0; ri < vol.ribs.length; ri += 1) {
        ctx.moveTo(vol.ribs[ri][0][0], vol.ribs[ri][0][1]);
        ctx.lineTo(vol.ribs[ri][1][0], vol.ribs[ri][1][1]);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // Crisp hand-inked warm sepia perimeter outline
    ctx.beginPath();
    tracePoly(ctx, vol.poly);
    ctx.strokeStyle = bStroke;
    ctx.lineWidth = vol.isPrimary ? baseLineW : Math.max(0.25, baseLineW * 0.85);
    ctx.stroke();
  }

  // 5. Engraved architectural details (buttresses, stairways, trusses, derrick crane)
  for (let li = 0; li < plan.lines.length; li += 1) {
    const ln = plan.lines[li];
    ctx.strokeStyle = ln.color;
    ctx.globalAlpha = ln.opacity ?? 1;
    ctx.lineWidth = Math.max(0.2, ln.weight * lmStrokeScale);
    ctx.beginPath();
    ctx.moveTo(ln.a[0], ln.a[1]);
    ctx.lineTo(ln.b[0], ln.b[1]);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  // 6. Ribbed cupolas, crossing spires, corner turrets, colonnade capitals & fountains
  for (let ci = 0; ci < plan.circles.length; ci += 1) {
    const c = plan.circles[ci];
    ctx.fillStyle = c.fill;
    ctx.strokeStyle = c.stroke;
    ctx.lineWidth = Math.max(0.22, c.strokeWeight * lmStrokeScale);
    ctx.beginPath();
    ctx.arc(c.pos[0], c.pos[1], c.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    if (c.ribs && c.ribs > 0) {
      ctx.lineWidth = Math.max(0.18, 0.44 * lmStrokeScale);
      ctx.beginPath();
      for (let rib = 0; rib < c.ribs; rib += 1) {
        const th = (rib * Math.PI) / c.ribs;
        ctx.moveTo(c.pos[0] + Math.cos(th) * c.r, c.pos[1] + Math.sin(th) * c.r);
        ctx.lineTo(c.pos[0] - Math.cos(th) * c.r, c.pos[1] - Math.sin(th) * c.r);
      }
      ctx.stroke();
    }
    if (c.innerRingFill) {
      ctx.fillStyle = c.innerRingFill;
      ctx.beginPath();
      ctx.arc(c.pos[0], c.pos[1], Math.max(0.6, c.r * 0.42), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    if (c.cross) {
      const cr = Math.max(0.8, c.r * 0.56);
      ctx.strokeStyle = c.stroke;
      ctx.lineWidth = Math.max(0.28, 0.78 * lmStrokeScale);
      ctx.beginPath();
      ctx.moveTo(c.pos[0] - cr, c.pos[1]);
      ctx.lineTo(c.pos[0] + cr, c.pos[1]);
      ctx.moveTo(c.pos[0], c.pos[1] - cr);
      ctx.lineTo(c.pos[0], c.pos[1] + cr);
      ctx.stroke();
    }
  }
}

/**
 * Draws a vertical connectivity facility (`stairway` / `elevator` / `ramp` / `portal`)
 * with architectural symbol and pre-solved collision-free directional caption pill on Canvas 2D.
 */
export function drawVerticalLinkCanvas(
  ctx: CanvasRenderingContext2D,
  placedLink: PlacedVerticalLinkPillItem,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  scaleComp: number,
): void {
  const link = placedLink.link;
  const [x, y] = link.position;
  const r = placedLink.iconRadius;
  const accent = resolveVerticalLinkColor(link.kind, palette, theme);

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Soft drop shadow
  ctx.fillStyle = palette.buildingShadow;
  ctx.beginPath();
  ctx.arc(x + 1.8 * scaleComp, y + 2.2 * scaleComp, r + 1.5 * scaleComp, 0, Math.PI * 2);
  ctx.fill();

  // Architectural icon base frame
  if (link.kind === 'elevator') {
    // Rotated diamond mechanical lift shaft
    ctx.beginPath();
    ctx.moveTo(x, y - r * 1.15);
    ctx.lineTo(x + r * 1.15, y);
    ctx.lineTo(x, y + r * 1.15);
    ctx.lineTo(x - r * 1.15, y);
    ctx.closePath();
    ctx.fillStyle = palette.verticalLinkBg;
    ctx.fill();
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.3, 1.75 * scaleComp);
    ctx.stroke();

    // Inner elevator shaft X-cage
    const cage = r * 0.46;
    ctx.strokeStyle = palette.verticalLinkStroke;
    ctx.lineWidth = Math.max(0.2, 1.1 * scaleComp);
    ctx.strokeRect(x - cage, y - cage, cage * 2, cage * 2);
    ctx.beginPath();
    ctx.moveTo(x - cage, y - cage);
    ctx.lineTo(x + cage, y + cage);
    ctx.moveTo(x + cage, y - cage);
    ctx.lineTo(x - cage, y + cage);
    ctx.stroke();
  } else if (link.kind === 'portal') {
    // Glowing arcane portal concentric circle
    ctx.fillStyle = accent;
    ctx.globalAlpha = 0.2;
    ctx.beginPath();
    ctx.arc(x, y, r * 1.38, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;

    ctx.fillStyle = palette.verticalLinkBg;
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.32, 1.8 * scaleComp);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.setLineDash([2.6 * scaleComp, 2.2 * scaleComp]);
    ctx.lineWidth = Math.max(0.2, 1.1 * scaleComp);
    ctx.beginPath();
    ctx.arc(x, y, r * 0.64, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // 4-point inner star spark
    const sp = r * 0.42;
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.moveTo(x, y - sp);
    ctx.lineTo(x + sp * 0.35, y - sp * 0.35);
    ctx.lineTo(x + sp, y);
    ctx.lineTo(x + sp * 0.35, y + sp * 0.35);
    ctx.lineTo(x, y + sp);
    ctx.lineTo(x - sp * 0.35, y + sp * 0.35);
    ctx.lineTo(x - sp, y);
    ctx.lineTo(x - sp * 0.35, y - sp * 0.35);
    ctx.closePath();
    ctx.fill();
  } else if (link.kind === 'ramp') {
    // Beveled stone carriage ramp frame
    ctx.fillStyle = palette.verticalLinkBg;
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.3, 1.75 * scaleComp);
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x - r, y - r * 0.88, r * 2, r * 1.76, 3.5 * scaleComp);
    } else {
      ctx.rect(x - r, y - r * 0.88, r * 2, r * 1.76);
    }
    ctx.fill();
    ctx.stroke();

    // Sloped ramp wedge & incline chevrons
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.26, 1.45 * scaleComp);
    ctx.beginPath();
    ctx.moveTo(x - r * 0.58, y + r * 0.42);
    ctx.lineTo(x + r * 0.58, y - r * 0.38);
    ctx.lineTo(x + r * 0.58, y + r * 0.42);
    ctx.closePath();
    ctx.stroke();
  } else {
    // `'stairway'`: stone stairwell frame with horizontal step treads
    ctx.fillStyle = palette.verticalLinkBg;
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.3, 1.75 * scaleComp);
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x - r * 0.95, y - r * 0.95, r * 1.9, r * 1.9, 3.5 * scaleComp);
    } else {
      ctx.rect(x - r * 0.95, y - r * 0.95, r * 1.9, r * 1.9);
    }
    ctx.fill();
    ctx.stroke();

    // 4 horizontal stone step treads
    ctx.strokeStyle = palette.verticalLinkStroke;
    ctx.lineWidth = Math.max(0.22, 1.25 * scaleComp);
    ctx.beginPath();
    for (let s = 0; s < 4; s += 1) {
      const sy = y - r * 0.52 + s * (r * 0.34);
      const half = r * (0.44 + s * 0.06);
      ctx.moveTo(x - half, sy);
      ctx.lineTo(x + half, sy);
    }
    ctx.stroke();
  }

  // Up / down directional arrow accent badge perched at top-right corner of icon
  const arrowY = link.direction === 'down' ? y + r * 0.55 : y - r * 0.58;
  const arrowX = x + r * 0.72;
  const ar = 3.2 * scaleComp;
  ctx.fillStyle = accent;
  ctx.beginPath();
  if (link.direction === 'down') {
    ctx.moveTo(arrowX - ar, arrowY - ar * 0.6);
    ctx.lineTo(arrowX + ar, arrowY - ar * 0.6);
    ctx.lineTo(arrowX, arrowY + ar * 0.9);
  } else {
    ctx.moveTo(arrowX - ar, arrowY + ar * 0.6);
    ctx.lineTo(arrowX + ar, arrowY + ar * 0.6);
    ctx.lineTo(arrowX, arrowY - ar * 0.9);
  }
  ctx.closePath();
  ctx.fill();

  // Compact directional tag pill (`▲ 往二层` / `▼ 往一层`) at globally solved zero-overlap coordinates
  const caption = placedLink.caption;
  const fs = Math.max(1.4, 9.2 * scaleComp);
  ctx.font = `600 ${fs}px ${theme.typography.sansFamily}`;
  const [px, py] = placedLink.pillCenter;
  const pillW = Math.max(placedLink.pillWidth, ctx.measureText(caption).width + 10 * scaleComp);
  const pillH = placedLink.pillHeight;

  ctx.fillStyle = palette.verticalLinkBg;
  ctx.globalAlpha = 0.92;
  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(0.22, 1.15 * scaleComp);
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(px - pillW * 0.5, py - pillH * 0.5, pillW, pillH, pillH * 0.45);
  } else {
    ctx.rect(px - pillW * 0.5, py - pillH * 0.5, pillW, pillH);
  }
  ctx.fill();
  ctx.stroke();
  ctx.globalAlpha = 1;

  ctx.fillStyle = palette.verticalLinkText;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(caption, px, py + 0.4 * scaleComp);

  ctx.restore();
}

/* -------------------------------------------------------------------------- */
/* Lot-Conforming Medial Ridge Fallback (Trapezoids / Irregular Polygons)     */
/* -------------------------------------------------------------------------- */

/**
 * Computes a principal-axis medial ridge line and SE shaded facet for non-rectangular
 * lot-conforming building footprints (trapezoids, skewed quads, pentagons) when the
 * standard bounding-box pitched facet solver yields a missing or stub ridge.
 */
export function computeMedialRidgeFallback(
  poly: readonly Vec2[],
): { ridge: [Vec2, Vec2] | null; shadedPoly: Vec2[] | null } {
  const n = poly.length;
  if (n < 3) return { ridge: null, shadedPoly: null };
  const [cx, cy] = computePolygonCentroid(poly);
  const angle = findLongestEdgeAngle(poly);
  const ux = Math.cos(angle);
  const uy = Math.sin(angle);
  const vx = -uy;
  const vy = ux;

  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const dx = poly[i][0] - cx;
    const dy = poly[i][1] - cy;
    const pu = dx * ux + dy * uy;
    const pv = dx * vx + dy * vy;
    if (pu < minU) minU = pu;
    if (pu > maxU) maxU = pu;
    if (pv < minV) minV = pv;
    if (pv > maxV) maxV = pv;
  }
  const spanU = maxU - minU;
  const spanV = maxV - minV;
  if (spanU < 1.2 || spanV < 0.8) return { ridge: null, shadedPoly: null };

  const inset = Math.min(spanU * 0.24, spanV * 0.42);
  const r0: Vec2 = [cx + ux * (minU + inset), cy + uy * (minU + inset)];
  const r1: Vec2 = [cx + ux * (maxU - inset), cy + uy * (maxU - inset)];
  const seSign = vx + vy >= 0 ? 1 : -1;
  const seHalf = (spanV * 0.5) * seSign;
  const shadedPoly: Vec2[] = [
    r0,
    r1,
    [cx + ux * (maxU - inset * 0.15) + vx * seHalf, cy + uy * (maxU - inset * 0.15) + vy * seHalf],
    [cx + ux * (minU + inset * 0.15) + vx * seHalf, cy + uy * (minU + inset * 0.15) + vy * seHalf],
  ];
  return { ridge: [r0, r1], shadedPoly };
}

/* -------------------------------------------------------------------------- */
/* Architectural Interior Floorplan Renderer (Canvas 2D, 4-Theme Poche Style) */
/* -------------------------------------------------------------------------- */

export interface InteriorThemePalette {
  sheetBg: string;
  gridLine: string;
  wallPoche: string;
  wallBorder: string;
  openingBg: string;
  openingStroke: string;
  glassStroke: string;
  stairStroke: string;
  furnitureFill: string;
  furnitureStroke: string;
  labelFill: string;
  labelHalo: string;
  floors: Record<InteriorFloorMaterial, string>;
}

export function resolveInteriorThemePalette(theme: ThemeTokens): InteriorThemePalette {
  if (theme.id === 'dark-tactical') {
    return {
      sheetBg: '#0b1017',
      gridLine: 'rgba(56, 189, 248, 0.08)',
      wallPoche: '#334155',
      wallBorder: '#e2e8f0',
      openingBg: '#0f172a',
      openingStroke: '#e5a93c',
      glassStroke: '#38bdf8',
      stairStroke: '#cbd5e1',
      furnitureFill: '#243041',
      furnitureStroke: '#94a3b8',
      labelFill: '#f1f5f9',
      labelHalo: 'rgba(11, 16, 23, 0.92)',
      floors: {
        stone: '#1b2432',
        marble: '#242e3e',
        wood: '#2a221d',
        carpet: '#3a2029',
        tile: '#1c2a33',
        garden: '#192f25',
        dirt: '#23201b',
        slate: '#17202b',
      },
    };
  }
  if (theme.id === 'modern-atlas') {
    return {
      sheetBg: '#f1f5f9',
      gridLine: 'rgba(148, 163, 184, 0.22)',
      wallPoche: '#1e293b',
      wallBorder: '#0f172a',
      openingBg: '#ffffff',
      openingStroke: '#1b4965',
      glassStroke: '#0284c7',
      stairStroke: '#334155',
      furnitureFill: '#e2e8f0',
      furnitureStroke: '#475569',
      labelFill: '#0f172a',
      labelHalo: 'rgba(255, 255, 255, 0.92)',
      floors: {
        stone: '#e5e7eb',
        marble: '#f8fafc',
        wood: '#e8dccb',
        carpet: '#e9d5d5',
        tile: '#dce8ee',
        garden: '#d1e4c9',
        dirt: '#e2d9c9',
        slate: '#cbd5e1',
      },
    };
  }
  if (theme.id === 'tracing-overlay') {
    return {
      sheetBg: '#ffffff',
      gridLine: 'rgba(100, 116, 139, 0.14)',
      wallPoche: '#334155',
      wallBorder: '#0f172a',
      openingBg: '#ffffff',
      openingStroke: '#475569',
      glassStroke: '#64748b',
      stairStroke: '#475569',
      furnitureFill: '#f1f5f9',
      furnitureStroke: '#64748b',
      labelFill: '#0f172a',
      labelHalo: 'rgba(255, 255, 255, 0.96)',
      floors: {
        stone: '#f4f4f5',
        marble: '#fafafa',
        wood: '#f5f1ea',
        carpet: '#f6efef',
        tile: '#f1f5f9',
        garden: '#eff5ee',
        dirt: '#f4f0e8',
        slate: '#e2e8f0',
      },
    };
  }
  // parchment-fantasy (default vintage architectural copperplate blueprint)
  return {
    sheetBg: '#eee3cd',
    gridLine: 'rgba(118, 90, 56, 0.14)',
    wallPoche: '#4a3726',
    wallBorder: '#2c1e12',
    openingBg: '#f6efe0',
    openingStroke: '#8c4a27',
    glassStroke: '#4a7a8c',
    stairStroke: '#543e2a',
    furnitureFill: '#dcc7a6',
    furnitureStroke: '#5c432c',
    labelFill: '#2a1d12',
    labelHalo: 'rgba(246, 239, 224, 0.92)',
    floors: {
      stone: '#e4d8c1',
      marble: '#f3ebd8',
      wood: '#d9c29e',
      carpet: '#cfa698',
      tile: '#d6dfd9',
      garden: '#cbd6b3',
      dirt: '#d6c6aa',
      slate: '#ccc5b8',
    },
  };
}

export function drawInteriorFloorplanCanvas(
  ctx: CanvasRenderingContext2D,
  plan: InteriorFloorplanSpec,
  theme: ThemeTokens,
  sceneWidth: number,
  sceneHeight: number,
  scaleComp = 1,
  showGrid = true,
): void {
  const pal = resolveInteriorThemePalette(theme);
  ctx.save();

  // 1. Sheet backdrop & drafting grid
  ctx.fillStyle = pal.sheetBg;
  ctx.fillRect(0, 0, sceneWidth, sceneHeight);
  if (showGrid) {
    const step = Math.max(24, Math.round(sceneWidth / 28));
    ctx.strokeStyle = pal.gridLine;
    ctx.lineWidth = Math.max(0.45, 0.75 * scaleComp);
    ctx.beginPath();
    for (let x = step; x < sceneWidth; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, sceneHeight);
    }
    for (let y = step; y < sceneHeight; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(sceneWidth, y);
    }
    ctx.stroke();
  }

  // 2. Building envelope soft drop shadow & plinth fill
  if (plan.envelope && plan.envelope.length >= 3) {
    ctx.beginPath();
    tracePolyOffset(ctx, plan.envelope, 6 * scaleComp, 8 * scaleComp);
    ctx.fillStyle = theme.isDark ? 'rgba(0, 0, 0, 0.48)' : 'rgba(42, 30, 18, 0.16)';
    ctx.fill('nonzero');
    ctx.beginPath();
    tracePoly(ctx, plan.envelope);
    ctx.fillStyle = pal.floors.stone;
    ctx.fill('nonzero');
  }

  // 3. Room zone floor fills + clipped architectural textures (wood planks / stone tiles / carpet)
  for (let i = 0; i < plan.rooms.length; i += 1) {
    const rm = plan.rooms[i];
    if (!rm.polygon || rm.polygon.length < 3) continue;
    const fill = pal.floors[rm.floorMaterial] ?? pal.floors.stone;
    ctx.save();
    ctx.beginPath();
    tracePoly(ctx, rm.polygon);
    ctx.fillStyle = fill;
    ctx.fill('nonzero');
    ctx.clip('nonzero');

    const [minX, minY, maxX, maxY] = computePolygonBounds(rm.polygon);
    if (rm.floorMaterial === 'wood') {
      ctx.strokeStyle = pal.wallPoche;
      ctx.globalAlpha = 0.11;
      ctx.lineWidth = Math.max(0.4, 0.75 * scaleComp);
      ctx.beginPath();
      for (let y = minY + 8; y < maxY; y += 8) {
        ctx.moveTo(minX, y);
        ctx.lineTo(maxX, y);
      }
      ctx.stroke();
    } else if (rm.floorMaterial === 'tile' || rm.floorMaterial === 'marble' || rm.floorMaterial === 'stone') {
      const tStep = rm.floorMaterial === 'tile' ? 12 : 18;
      ctx.strokeStyle = pal.wallPoche;
      ctx.globalAlpha = rm.floorMaterial === 'marble' ? 0.08 : 0.12;
      ctx.lineWidth = Math.max(0.35, 0.65 * scaleComp);
      ctx.beginPath();
      for (let x = minX + tStep; x < maxX; x += tStep) {
        ctx.moveTo(x, minY);
        ctx.lineTo(x, maxY);
      }
      for (let y = minY + tStep; y < maxY; y += tStep) {
        ctx.moveTo(minX, y);
        ctx.lineTo(maxX, y);
      }
      ctx.stroke();
    } else if (rm.floorMaterial === 'garden') {
      const [gcx, gcy] = computePolygonCentroid(rm.polygon);
      const r = Math.max(4, Math.min(maxX - minX, maxY - minY) * 0.12);
      ctx.fillStyle = theme.isDark ? 'rgba(74, 124, 89, 0.4)' : 'rgba(116, 148, 92, 0.36)';
      ctx.beginPath();
      ctx.arc(gcx - r * 1.1, gcy - r * 0.6, r, 0, Math.PI * 2);
      ctx.arc(gcx + r * 1.0, gcy + r * 0.7, r * 0.85, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // 4. Stairs with tread lines & direction arrow
  for (let i = 0; i < plan.stairs.length; i += 1) {
    const st = plan.stairs[i];
    if (!st.polygon || st.polygon.length < 3) continue;
    ctx.save();
    ctx.beginPath();
    tracePoly(ctx, st.polygon);
    ctx.fillStyle = pal.floors.marble;
    ctx.fill('nonzero');
    ctx.strokeStyle = pal.stairStroke;
    ctx.lineWidth = Math.max(0.7, 1.2 * scaleComp);
    ctx.stroke();

    const [scx, scy] = computePolygonCentroid(st.polygon);
    const [b0, b1, b2, b3] = computePolygonBounds(st.polygon);
    const len = Math.max(12, Math.hypot(b2 - b0, b3 - b1) * 0.52);
    const ux = Math.cos(st.directionAngle);
    const uy = Math.sin(st.directionAngle);
    const nx = -uy;
    const ny = ux;
    const treadHalf = Math.max(5, Math.min(b2 - b0, b3 - b1) * 0.4);
    const nSteps = Math.max(3, Math.min(18, st.steps));
    ctx.beginPath();
    for (let s = 1; s < nSteps; s += 1) {
      const d = (s / nSteps - 0.5) * len;
      const px = scx + ux * d;
      const py = scy + uy * d;
      ctx.moveTo(px - nx * treadHalf, py - ny * treadHalf);
      ctx.lineTo(px + nx * treadHalf, py + ny * treadHalf);
    }
    ctx.moveTo(scx - ux * len * 0.42, scy - uy * len * 0.42);
    ctx.lineTo(scx + ux * len * 0.42, scy + uy * len * 0.42);
    ctx.stroke();
    ctx.restore();
  }

  // 5. Furniture architectural glyphs
  for (let i = 0; i < plan.furniture.length; i += 1) {
    const fn = plan.furniture[i];
    ctx.save();
    ctx.translate(fn.position[0], fn.position[1]);
    ctx.rotate(fn.angle);
    const hw = Math.max(2, fn.width * 0.5);
    const hh = Math.max(2, fn.height * 0.5);
    ctx.fillStyle = fn.kind === 'carpet_runner'
      ? pal.floors.carpet
      : fn.kind === 'fountain'
        ? theme.water.lakeFill
        : pal.furnitureFill;
    ctx.strokeStyle = pal.furnitureStroke;
    ctx.lineWidth = Math.max(0.65, 1.05 * scaleComp);

    if (fn.kind === 'round_table' || fn.kind === 'fountain' || fn.kind === 'cauldron' || fn.kind === 'barrel' || fn.kind === 'pillar' || fn.kind === 'statue') {
      const r = Math.max(hw, hh);
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      if (fn.kind === 'fountain') {
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.45, 0, Math.PI * 2);
        ctx.stroke();
      }
    } else {
      ctx.fillRect(-hw, -hh, hw * 2, hh * 2);
      ctx.strokeRect(-hw, -hh, hw * 2, hh * 2);
      if (fn.kind === 'bed' || fn.kind === 'bed_infirmary') {
        ctx.fillStyle = pal.openingBg;
        ctx.fillRect(-hw + 1.5, -hh + 1.5, Math.max(3, hw * 0.55), Math.max(3, hh * 2 - 3));
        ctx.strokeRect(-hw + 1.5, -hh + 1.5, Math.max(3, hw * 0.55), Math.max(3, hh * 2 - 3));
      } else if (fn.kind === 'bookshelf') {
        ctx.beginPath();
        ctx.moveTo(-hw + 2, 0);
        ctx.lineTo(hw - 2, 0);
        ctx.stroke();
      } else if (fn.kind === 'fireplace') {
        ctx.fillStyle = theme.isDark ? '#e5a93c' : '#a63d2d';
        ctx.beginPath();
        ctx.arc(0, 0, Math.min(hw, hh) * 0.45, 0, Math.PI * 2);
        ctx.fill();
      } else if (fn.kind === 'altar' || fn.kind === 'throne') {
        ctx.beginPath();
        ctx.moveTo(-hw * 0.55, 0);
        ctx.lineTo(hw * 0.55, 0);
        ctx.moveTo(0, -hh * 0.55);
        ctx.lineTo(0, hh * 0.55);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // 6. Thick cut structural poche walls
  ctx.lineCap = 'square';
  ctx.lineJoin = 'miter';
  for (let i = 0; i < plan.walls.length; i += 1) {
    const wl = plan.walls[i];
    const t = Math.max(2, wl.thickness);
    ctx.strokeStyle = pal.wallBorder;
    ctx.lineWidth = t + Math.max(0.8, 1.4 * scaleComp);
    ctx.beginPath();
    ctx.moveTo(wl.from[0], wl.from[1]);
    ctx.lineTo(wl.to[0], wl.to[1]);
    ctx.stroke();

    ctx.strokeStyle = pal.wallPoche;
    ctx.lineWidth = t;
    ctx.beginPath();
    ctx.moveTo(wl.from[0], wl.from[1]);
    ctx.lineTo(wl.to[0], wl.to[1]);
    ctx.stroke();
  }

  // 7. Structural columns / pillars
  if (plan.pillars.length > 0) {
    ctx.fillStyle = pal.wallPoche;
    ctx.strokeStyle = pal.wallBorder;
    ctx.lineWidth = Math.max(0.7, 1.2 * scaleComp);
    for (let i = 0; i < plan.pillars.length; i += 1) {
      const p = plan.pillars[i];
      ctx.beginPath();
      ctx.arc(p.position[0], p.position[1], Math.max(2, p.radius), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  // 8. Door openings + 90° door swing arcs & window glazing slots
  for (let i = 0; i < plan.openings.length; i += 1) {
    const op = plan.openings[i];
    const hw = Math.max(3, op.width * 0.5);
    const ht = Math.max(2, (op.wallThickness ?? plan.wallThickness) * 0.5 + 1.2);
    ctx.save();
    ctx.translate(op.position[0], op.position[1]);
    ctx.rotate(op.angle);

    // Clear wall opening
    ctx.fillStyle = pal.openingBg;
    ctx.fillRect(-hw, -ht, hw * 2, ht * 2);

    if (op.kind === 'window') {
      ctx.strokeStyle = pal.glassStroke;
      ctx.lineWidth = Math.max(0.85, 1.4 * scaleComp);
      ctx.strokeRect(-hw, -ht * 0.45, hw * 2, ht * 0.9);
      ctx.beginPath();
      ctx.moveTo(-hw, 0);
      ctx.lineTo(hw, 0);
      ctx.stroke();
    } else if (op.kind === 'door' || op.kind === 'double_door') {
      const swing = op.swingSign ?? 1;
      ctx.strokeStyle = pal.openingStroke;
      ctx.lineWidth = Math.max(0.8, 1.25 * scaleComp);
      if (op.kind === 'double_door') {
        const lw = hw;
        ctx.beginPath();
        ctx.moveTo(-hw, 0);
        ctx.lineTo(-hw, lw * swing);
        ctx.moveTo(hw, 0);
        ctx.lineTo(hw, lw * swing);
        ctx.stroke();
        ctx.globalAlpha = 0.58;
        ctx.setLineDash([2.2, 2.2]);
        ctx.beginPath();
        ctx.arc(-hw, 0, lw, swing > 0 ? 0 : -Math.PI * 0.5, swing > 0 ? Math.PI * 0.5 : 0);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(hw, 0, lw, swing > 0 ? Math.PI * 0.5 : Math.PI, swing > 0 ? Math.PI : Math.PI * 1.5);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
      } else {
        const lw = hw * 2;
        ctx.beginPath();
        ctx.moveTo(-hw, 0);
        ctx.lineTo(-hw, lw * swing);
        ctx.stroke();
        ctx.globalAlpha = 0.58;
        ctx.setLineDash([2.4, 2.2]);
        ctx.beginPath();
        ctx.arc(-hw, 0, lw, swing > 0 ? 0 : -Math.PI * 0.5, swing > 0 ? Math.PI * 0.5 : 0);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
      }
    }
    ctx.restore();
  }

  // 9. Room labels with soft halo
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  const fontFamily = theme.id === 'modern-atlas' ? theme.typography.sansFamily : theme.typography.serifFamily;
  for (let i = 0; i < plan.rooms.length; i += 1) {
    const rm = plan.rooms[i];
    if (!rm.name || !rm.polygon || rm.polygon.length < 3) continue;
    const [lx, ly] = rm.labelPosition ?? computePolygonCentroid(rm.polygon);
    const fs = Math.max(8, Math.min(15, 11.5 * scaleComp));
    ctx.font = `700 ${fs}px ${fontFamily}`;
    ctx.strokeStyle = pal.labelHalo;
    ctx.lineWidth = Math.max(2, 3.6 * scaleComp);
    ctx.strokeText(rm.name, lx, ly);
    ctx.fillStyle = pal.labelFill;
    ctx.fillText(rm.name, lx, ly);
    if (typeof rm.areaSqm === 'number' && Number.isFinite(rm.areaSqm)) {
      const subFs = Math.max(6.5, fs * 0.72);
      ctx.font = `500 ${subFs}px ${theme.typography.monoFamily}`;
      const sub = `${Math.round(rm.areaSqm)} m²`;
      ctx.strokeText(sub, lx, ly + fs * 1.05);
      ctx.globalAlpha = 0.78;
      ctx.fillText(sub, lx, ly + fs * 1.05);
      ctx.globalAlpha = 1;
    }
  }

  ctx.restore();
}

/* -------------------------------------------------------------------------- */
/* Wave 7: 10 Semantic Void Fillers (Canvas 2D — Zero Bare Beige Holes!)      */
/* -------------------------------------------------------------------------- */

export function resolveEffectiveVoidSemantic(
  blk: StreetBlockZone,
  layout: StreetLayoutScene,
): BlockVoidSemantic | null {
  if (blk.voidSemantic) return blk.voidSemantic;
  if (blk.kind === 'park' || blk.intentionalMacroVoid) {
    if (layout.morphology === 'japanese_castletown') return 'pine_forest_core';
    if (layout.morphology === 'soviet_mikrorayon') return 'mikrorayon_park';
    if (layout.morphology === 'modern_metropolis') {
      return layout.morphologySubtype === 'cellular_squares' ? 'cellular_square' : 'central_park';
    }
    if (layout.morphology === 'haussmann_baroque') return 'bosquets';
    if (layout.morphology === 'canal_venice') return 'binnentuinen';
    return 'kitchen_garden';
  }
  return null;
}

export function resolveSemanticVoidPolygon(
  blk: StreetBlockZone,
  semantic: BlockVoidSemantic,
): readonly Vec2[] | null {
  const poly = blk.polygon;
  if (!poly || poly.length < 3) return null;
  if (blk.intentionalMacroVoid === true || blk.kind === 'park' || blk.kind === 'plaza') {
    return poly;
  }
  if (blk.courtyard && blk.courtyard.length >= 3) {
    return blk.courtyard;
  }
  const [cx, cy] = computePolygonCentroid(poly);
  const insetScale = semantic === 'binnentuinen' ? 0.76 : 0.68;
  const inset: Vec2[] = [];
  for (let i = 0; i < poly.length; i += 1) {
    inset.push([cx + (poly[i][0] - cx) * insetScale, cy + (poly[i][1] - cy) * insetScale]);
  }
  return inset;
}

export interface SemanticCanopyCircle {
  x: number;
  y: number;
  r: number;
}

export function computeSemanticCanopyCircles(
  blkId: string,
  minX: number,
  minY: number,
  w: number,
  h: number,
  count: number,
  baseR: number,
  perimeterBias = false,
): SemanticCanopyCircle[] {
  const pts: SemanticCanopyCircle[] = [];
  for (let i = 0; i < count; i += 1) {
    let rx = ((deterministicHash(`${blkId}_tx_${i}`) % 1000) / 1000) * 0.88 + 0.06;
    let ry = ((deterministicHash(`${blkId}_ty_${i}`) % 1000) / 1000) * 0.88 + 0.06;
    if (perimeterBias) {
      const dx = rx - 0.5;
      const dy = ry - 0.5;
      const dist = Math.hypot(dx, dy);
      if (dist < 0.24) {
        const ang = ((deterministicHash(`${blkId}_pa_${i}`) % 628) / 100);
        const rad = 0.28 + ((deterministicHash(`${blkId}_pr_${i}`) % 100) / 100) * 0.19;
        rx = Math.max(0.05, Math.min(0.95, 0.5 + Math.cos(ang) * rad));
        ry = Math.max(0.05, Math.min(0.95, 0.5 + Math.sin(ang) * rad));
      }
    }
    const rs = 0.72 + ((deterministicHash(`${blkId}_tr_${i}`) % 100) / 100) * 0.62;
    pts.push({ x: minX + w * rx, y: minY + h * ry, r: baseR * rs });
  }
  return pts;
}

export function drawBlockSemanticVoidCanvas(
  ctx: CanvasRenderingContext2D,
  blk: StreetBlockZone,
  semantic: BlockVoidSemantic,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  unitScale = 1,
): void {
  const voidPoly = resolveSemanticVoidPolygon(blk, semantic);
  if (!voidPoly || voidPoly.length < 3) return;
  const poly = blk.polygon;
  const isDark = palette.isUnderworld || theme.isDark;
  const isTracing = theme.id === 'tracing-overlay' && !isDark;
  const [minX, minY, maxX, maxY] = computePolygonBounds(voidPoly);
  const [cx, cy] = computePolygonCentroid(voidPoly);
  const w = Math.max(4, maxX - minX);
  const h = Math.max(4, maxY - minY);
  const minSpan = Math.min(w, h);
  const seed = deterministicHash(blk.id);

  ctx.save();
  ctx.beginPath();
  tracePoly(ctx, poly);
  ctx.clip('nonzero');
  if (voidPoly !== poly) {
    ctx.beginPath();
    tracePoly(ctx, voidPoly);
    ctx.clip('nonzero');
  }

  const drawOrganicCanopy = (
    count: number,
    baseR: number,
    darkCol: string,
    midCol: string,
    lightCol: string,
    perimeterBias = false,
  ): void => {
    const pts = computeSemanticCanopyCircles(
      blk.id,
      minX,
      minY,
      w,
      h,
      count,
      baseR,
      perimeterBias,
    );
    ctx.fillStyle = darkCol;
    ctx.beginPath();
    for (let i = 0; i < pts.length; i += 1) {
      const p = pts[i];
      ctx.moveTo(p.x + p.r * 1.12 + 0.9, p.y + 1.0);
      ctx.arc(p.x + 0.9, p.y + 1.0, p.r * 1.12, 0, Math.PI * 2);
    }
    ctx.fill('nonzero');
    ctx.fillStyle = midCol;
    ctx.beginPath();
    for (let i = 0; i < pts.length; i += 1) {
      const p = pts[i];
      ctx.moveTo(p.x + p.r, p.y);
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
    }
    ctx.fill('nonzero');
    ctx.fillStyle = lightCol;
    ctx.globalAlpha = 0.58;
    ctx.beginPath();
    for (let i = 0; i < pts.length; i += 1) {
      const p = pts[i];
      const lr = p.r * 0.56;
      ctx.moveTo(p.x - p.r * 0.2 + lr, p.y - p.r * 0.2);
      ctx.arc(p.x - p.r * 0.2, p.y - p.r * 0.2, lr, 0, Math.PI * 2);
    }
    ctx.fill('nonzero');
    ctx.globalAlpha = 1;
  };

  switch (semantic) {
    case 'kitchen_garden':
    case 'binnentuinen': {
      const baseBg = isTracing ? '#eef4ec' : isDark ? '#1e3326' : semantic === 'binnentuinen' ? '#c2d8a8' : '#ccd8b4';
      const hedgeCol = isTracing ? '#94a3b8' : isDark ? '#3a6646' : '#6c8756';
      ctx.fillStyle = baseBg;
      ctx.fillRect(minX, minY, w, h);
      const step = Math.max(7, Math.min(18, minSpan * 0.26));
      ctx.strokeStyle = hedgeCol;
      ctx.globalAlpha = 0.42;
      ctx.lineWidth = Math.max(0.45, 0.9 * unitScale);
      ctx.beginPath();
      for (let gx = minX + step; gx < maxX; gx += step) {
        ctx.moveTo(gx, minY);
        ctx.lineTo(gx, maxY);
      }
      for (let gy = minY + step; gy < maxY; gy += step) {
        ctx.moveTo(minX, gy);
        ctx.lineTo(maxX, gy);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
      const nTrees = Math.min(18, Math.max(3, Math.floor((w * h) / (step * step * 2.2))));
      drawOrganicCanopy(
        nTrees,
        Math.max(1.8, Math.min(4.8, step * 0.28)),
        isDark ? '#14261b' : '#587046',
        isDark ? '#2a4d36' : '#7b9963',
        isDark ? '#3f6c4c' : '#a4be89',
      );
      break;
    }

    case 'lightwell': {
      // Warm architectural taupe interior courtyard (eliminates cold asphalt-grey bleeding to street curbs)
      ctx.fillStyle = isTracing ? '#e5e7eb' : isDark ? '#1e2430' : '#d2c7b4';
      ctx.globalAlpha = isTracing ? 0.5 : isDark ? 0.72 : 0.78;
      ctx.fillRect(minX, minY, w, h);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = isTracing ? 'rgba(148,163,184,0.35)' : isDark ? 'rgba(0,0,0,0.34)' : 'rgba(92,74,52,0.28)';
      ctx.lineWidth = Math.max(0.6, 1.4 * unitScale);
      ctx.beginPath();
      tracePoly(ctx, voidPoly);
      ctx.stroke();
      if (minSpan >= 10) {
        drawOrganicCanopy(
          1 + (seed % 2),
          Math.max(1.5, Math.min(3.5, minSpan * 0.2)),
          isDark ? '#0f1d16' : '#3d5239',
          isDark ? '#243c2c' : '#587351',
          isDark ? '#35543e' : '#78966e',
        );
      }
      break;
    }

    case 'bosquets': {
      ctx.fillStyle = isTracing ? '#e2ece1' : isDark ? '#172b20' : '#4a6b48';
      ctx.fillRect(minX, minY, w, h);
      // Symmetric formal stone allees
      const walkCol = isTracing ? '#ffffff' : isDark ? '#394656' : '#e5dbc4';
      ctx.strokeStyle = walkCol;
      ctx.lineWidth = Math.max(2.0, minSpan * 0.08);
      ctx.beginPath();
      ctx.moveTo(minX, cy);
      ctx.lineTo(maxX, cy);
      ctx.moveTo(cx, minY);
      ctx.lineTo(cx, maxY);
      ctx.moveTo(minX, minY);
      ctx.lineTo(maxX, maxY);
      ctx.moveTo(maxX, minY);
      ctx.lineTo(minX, maxY);
      ctx.stroke();
      // Central reflecting basin
      const br = Math.max(3.5, minSpan * 0.16);
      ctx.fillStyle = palette.waterFill;
      ctx.strokeStyle = walkCol;
      ctx.lineWidth = Math.max(1.0, 2.2 * unitScale);
      ctx.beginPath();
      ctx.arc(cx, cy, br, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }

    case 'pine_forest_core': {
      // Tokyo Imperial Palace signature deep dark olive pine canopy sea (65-75% overlap coverage)
      ctx.fillStyle = isTracing ? '#dbe6da' : isDark ? '#152014' : '#34482f';
      ctx.fillRect(minX, minY, w, h);
      const count = Math.min(480, Math.max(28, Math.floor((w * h) / 56)));
      const pineR = Math.max(2.8, Math.min(12.5, Math.sqrt((w * h) / count) * 0.62));
      drawOrganicCanopy(
        count,
        pineR,
        isTracing ? '#b5cbb3' : '#283924',
        isTracing ? '#cbd9ca' : '#34482f',
        isTracing ? '#dfe9de' : '#43593b',
      );
      break;
    }

    case 'gravel_forecourt': {
      ctx.fillStyle = isTracing ? '#f1f5f9' : isDark ? '#2d3540' : '#ebe4d6';
      ctx.fillRect(minX, minY, w, h);
      // Subtle raked horizontal gravel striations
      ctx.strokeStyle = isDark ? 'rgba(226,232,240,0.08)' : 'rgba(110,92,68,0.14)';
      ctx.lineWidth = Math.max(0.4, 0.7 * unitScale);
      ctx.beginPath();
      for (let gy = minY + 5; gy < maxY; gy += 6) {
        ctx.moveTo(minX, gy);
        ctx.lineTo(maxX, gy);
      }
      ctx.stroke();
      // Sentinel pine dots flanking perimeter
      drawOrganicCanopy(
        Math.min(14, Math.max(4, Math.floor(w / 24))),
        Math.max(2.0, Math.min(4.8, minSpan * 0.08)),
        '#283924',
        '#34482f',
        '#43593b',
      );
      break;
    }

    case 'mikrorayon_park': {
      // Sunlit green lawn + clustered perimeter conifer dots (NO per-block blue fountain pond;
      // true central lake is drawn solely by water feature `wf-sov-central-pond`!)
      ctx.fillStyle = isTracing ? '#e5f0e3' : isDark ? '#1c3326' : '#8fb37d';
      ctx.fillRect(minX, minY, w, h);
      const count = Math.min(110, Math.max(10, Math.floor((w * h) / 260)));
      drawOrganicCanopy(
        count,
        Math.max(1.8, Math.min(6.4, minSpan * 0.095)),
        isDark ? '#14261b' : '#4a6b42',
        isDark ? '#254a32' : '#658c56',
        isDark ? '#3a6e4b' : '#8fb37d',
        true,
      );
      break;
    }

    case 'athletic_field': {
      ctx.fillStyle = isTracing ? '#e7efe6' : isDark ? '#1f3628' : '#96b882';
      ctx.fillRect(minX, minY, w, h);
      const rx = Math.max(6, w * 0.36);
      const ry = Math.max(4, h * 0.32);
      // Brick-red oval running track
      ctx.fillStyle = isTracing ? '#d6d3d1' : '#b85c4a';
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.fill();
      // Inner emerald sports pitch
      ctx.fillStyle = isTracing ? '#ecfdf5' : '#639b57';
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx * 0.72, ry * 0.68, 0, 0, Math.PI * 2);
      ctx.fill();
      // Center field line & circle
      ctx.strokeStyle = 'rgba(255,255,255,0.75)';
      ctx.lineWidth = Math.max(0.5, 0.9 * unitScale);
      ctx.beginPath();
      ctx.moveTo(cx, cy - ry * 0.62);
      ctx.lineTo(cx, cy + ry * 0.62);
      ctx.moveTo(cx + ry * 0.22, cy);
      ctx.arc(cx, cy, ry * 0.22, 0, Math.PI * 2);
      ctx.stroke();
      break;
    }

    case 'central_park': {
      // Bright sunlit meadow + lush 55-68% deciduous canopy sea (NO duplicate fake ellipse lake;
      // true reservoir is drawn solely by water feature `wf-mod-reservoir`!)
      ctx.fillStyle = isTracing ? '#e5f0e2' : isDark ? '#1d3625' : '#9ab87e';
      ctx.fillRect(minX, minY, w, h);
      if (!isTracing) {
        ctx.fillStyle = isDark ? 'rgba(62, 115, 76, 0.26)' : 'rgba(182, 206, 134, 0.42)';
        ctx.beginPath();
        ctx.ellipse(cx - w * 0.14, cy + h * 0.12, Math.max(6, w * 0.22), Math.max(4, h * 0.14), -0.18, 0, Math.PI * 2);
        ctx.fill();
      }
      const count = Math.min(420, Math.max(24, Math.floor((w * h) / 68)));
      const parkR = Math.max(2.6, Math.min(11.5, Math.sqrt((w * h) / count) * 0.56));
      drawOrganicCanopy(
        count,
        parkR,
        isDark ? '#132619' : '#3f6034',
        isDark ? '#274f32' : '#5d844b',
        isDark ? '#3e734c' : '#88ad6c',
      );
      break;
    }

    case 'cellular_square': {
      // Savannah Oglethorpe green square: diagonal cross-paths, central monument, perimeter shade trees
      ctx.fillStyle = isTracing ? '#e6efe4' : isDark ? '#1d3326' : '#a8c28c';
      ctx.fillRect(minX, minY, w, h);
      const pathCol = isTracing ? '#ffffff' : isDark ? '#3e4c5b' : '#ebe2cc';
      ctx.strokeStyle = pathCol;
      ctx.lineWidth = Math.max(1.8, minSpan * 0.085);
      ctx.beginPath();
      ctx.moveTo(minX, minY);
      ctx.lineTo(maxX, maxY);
      ctx.moveTo(maxX, minY);
      ctx.lineTo(minX, maxY);
      ctx.moveTo(minX, cy);
      ctx.lineTo(maxX, cy);
      ctx.moveTo(cx, minY);
      ctx.lineTo(cx, maxY);
      ctx.stroke();
      drawOrganicCanopy(
        8,
        Math.max(2.0, Math.min(4.8, minSpan * 0.12)),
        isDark ? '#132619' : '#4d6b41',
        isDark ? '#294f34' : '#6e9158',
        isDark ? '#3f734e' : '#97b57c',
      );
      // Central monument plinth
      ctx.fillStyle = pathCol;
      ctx.strokeStyle = palette.buildingStroke;
      ctx.lineWidth = Math.max(0.5, 1.0 * unitScale);
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(2.0, minSpan * 0.09), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
  }

  ctx.restore();
}

