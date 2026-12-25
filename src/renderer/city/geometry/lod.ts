/**
 * World Map Studio — City Street Layout — Color Math, Classical Serif Stack & 3-Tier Zoom LOD Resolution
 *
 * Pure TypeScript, zero React dependencies.
 */

/** Local classical serif font stack (zero external CDN requests). */
export const CLASSICAL_SERIF_FONT =
  '"Noto Serif SC", "Songti SC", "STSong", "Georgia", "Palatino", serif';

/* -------------------------------------------------------------------------- */
/* Color Manipulation & Cached 2.5D Pitched Roof Slope Derivation             */
/* -------------------------------------------------------------------------- */

const HEX_SHORT_RE = /^#([0-9a-fA-F]{3})$/;

const HEX_LONG_RE = /^#([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?$/;

interface RgbTuple {
  r: number;
  g: number;
  b: number;
}

function clampByte(v: number): number {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return Math.round(v);
}

export function parseCssHexRgb(color: string): RgbTuple | null {
  const trimmed = color.trim();
  const longMatch = HEX_LONG_RE.exec(trimmed);
  if (longMatch) {
    const num = parseInt(longMatch[1], 16);
    return {
      r: (num >> 16) & 255,
      g: (num >> 8) & 255,
      b: num & 255,
    };
  }
  const shortMatch = HEX_SHORT_RE.exec(trimmed);
  if (shortMatch) {
    const h = shortMatch[1];
    return {
      r: parseInt(h[0] + h[0], 16),
      g: parseInt(h[1] + h[1], 16),
      b: parseInt(h[2] + h[2], 16),
    };
  }
  return null;
}

export function rgbToHex(r: number, g: number, b: number): string {
  const rr = clampByte(r);
  const gg = clampByte(g);
  const bb = clampByte(b);
  return `#${((1 << 24) | (rr << 16) | (gg << 8) | bb).toString(16).slice(1)}`;
}

export function blendHexColors(hexA: string, hexB: string, weightB: number): string {
  const a = parseCssHexRgb(hexA);
  const b = parseCssHexRgb(hexB);
  if (!a || !b) return hexA;
  const t = weightB < 0 ? 0 : weightB > 1 ? 1 : weightB;
  const inv = 1 - t;
  return rgbToHex(
    a.r * inv + b.r * t,
    a.g * inv + b.g * t,
    a.b * inv + b.b * t,
  );
}

/**
 * Computes WCAG sRGB relative luminance (`0..1`) for any CSS hex color.
 * Returns `0.5` for unparseable colors.
 */
export function computeHexRelativeLuminance(hex: string): number {
  const rgb = parseCssHexRgb(hex);
  if (!rgb) return 0.5;
  const toLin = (c: number): number => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLin(rgb.r) + 0.7152 * toLin(rgb.g) + 0.0722 * toLin(rgb.b);
}

/**
 * Guarantees a light-theme vintage copperplate fill never falls into dark jet-black,
 * dark-slate, or muddy liver-brown territory (`L < 0.35`).
 */
export function enforceCopperplateLightLuminance(
  hex: string,
  fallbackWarmHex = '#baa184',
  minLuminance = 0.35,
): string {
  const rgb = parseCssHexRgb(hex);
  if (!rgb) return fallbackWarmHex;
  const lum = computeHexRelativeLuminance(hex);
  if (lum >= minLuminance) return hex;
  // Blend progressively toward warm limestone fallback until strictly >= minLuminance
  for (let step = 1; step <= 8; step += 1) {
    const cand = blendHexColors(hex, fallbackWarmHex, step / 8);
    if (computeHexRelativeLuminance(cand) >= minLuminance) {
      return cand;
    }
  }
  return fallbackWarmHex;
}

/* -------------------------------------------------------------------------- */
/* 3-Tier Cartographic Zoom LOD Generalization Helper                         */
/* -------------------------------------------------------------------------- */

export interface StreetZoomLodState {
  tier: 1 | 2 | 3;
  /** Smooth [0..1] opacity multiplier for ultra-fine sepia hairlines in LOD 2..3. */
  hairlineAlpha: number;
  /** Smooth [0..1] opacity multiplier for pitched roof facets, ridge crests & street craft. */
  detailAlpha: number;
  /** Smooth [0..1] opacity multiplier for L4 pedestrian passages (0 at LOD 1, fades in at LOD 2, 1 at LOD 3). */
  passageAlpha: number;
  /** True at LOD 1 (`zoom < 1.25`): borderless muted-solid architectural massing. */
  isMacroOverview: boolean;
  /** True at LOD 3 (`zoom >= 3.20`): full crisp deep-eave pitched facets, jitter, doorways & quay craft. */
  isStreetLevel: boolean;
  /** True at >= 550%–600%+ ultra-micro street zoom (`zoom >= 5.50`): finer tile courses, chimneys/dormers & courtyard paving/shrubs. */
  isUltraMicro: boolean;
  /** Smooth [0..1] opacity multiplier for >= 600% ultra-micro architectural detail. */
  ultraMicroAlpha: number;
}

function smoothstepLod(edge0: number, edge1: number, x: number): number {
  if (x <= edge0) return 0;
  if (x >= edge1) return 1;
  const t = (x - edge0) / (edge1 - edge0);
  return t * t * (3 - 2 * t);
}

/**
 * Resolves the 3-tier cartographic LOD state from viewport zoom scale:
 *   - LOD 1 (`zoom < 1.25`): borderless warm architectural massing + suppressed L4 passage clutter (zero black waffle!)
 *   - LOD 2 (`1.25 <= zoom < 3.20`): smooth alpha fade-in of L4 pedestrian passages & crisp sepia roof hairlines
 *   - LOD 3 (`zoom >= 3.20` to `24.0`): full deep-eave dual-slope/hipped roofs, micro-jitter, doorways & stone quays
 *   - Ultra-Micro (`zoom >= 5.50`): finer roof tile courses, chimney/dormer accents & courtyard paths/shrubs
 */
export function resolveStreetZoomLod(viewportScale: number | undefined): StreetZoomLodState {
  const zoom =
    typeof viewportScale === 'number' && Number.isFinite(viewportScale) && viewportScale > 0
      ? viewportScale
      : 1;
  if (zoom < 1.25) {
    return {
      tier: 1,
      hairlineAlpha: 0,
      detailAlpha: 0,
      passageAlpha: 0,
      isMacroOverview: true,
      isStreetLevel: false,
      isUltraMicro: false,
      ultraMicroAlpha: 0,
    };
  }
  if (zoom < 3.2) {
    return {
      tier: 2,
      hairlineAlpha: 0.24 + 0.76 * smoothstepLod(1.25, 2.55, zoom),
      detailAlpha: smoothstepLod(2.15, 3.2, zoom),
      passageAlpha: 0.38 + 0.62 * smoothstepLod(1.25, 2.05, zoom),
      isMacroOverview: false,
      isStreetLevel: false,
      isUltraMicro: false,
      ultraMicroAlpha: 0,
    };
  }
  const isUltraMicro = zoom >= 5.5;
  return {
    tier: 3,
    hairlineAlpha: 1,
    detailAlpha: 1,
    passageAlpha: 1,
    isMacroOverview: false,
    isStreetLevel: true,
    isUltraMicro,
    ultraMicroAlpha: isUltraMicro ? Math.max(0.45, smoothstepLod(5.2, 6.2, zoom)) : 0,
  };
}
