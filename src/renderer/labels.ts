/**
 * World Map Studio — Priority-Based Screen-Space Label Collision Avoidance
 *
 * Pure TypeScript, zero DOM / React dependencies.
 * Ensures legible typography at every zoom level without overlapping glyphs,
 * progressively revealing secondary settlements as the user zooms in.
 */

import type {
  BBox,
  LabelStyleKind,
  RenderedLabel,
  ThemeId,
  Vec2,
  ViewportTransform,
} from '../schema';
import { getZoomLodTier } from './viewport';

export type LabelQuadrant = 'bottom' | 'top' | 'right' | 'left' | 'center';

export interface PositionedLabel extends RenderedLabel {
  /** Adjusted world anchor position (e.g. offset below/above/beside settlement icon). */
  anchorPosition: Vec2;
  /** Chosen placement quadrant from four-quadrant collision avoidance. */
  quadrant?: LabelQuadrant;
  /** Effective font size in screen pixels for the current viewportScale. */
  computedFontSize: number;
  /** Estimated rendered width in screen pixels. */
  estimatedWidth: number;
  /** Estimated rendered height in screen pixels. */
  estimatedHeight: number;
  /** Screen-space bounding box [minX, minY, maxX, maxY] relative to world origin * scale. */
  screenBox: BBox;
}

export interface LabelLayoutOptions {
  /** Optional visible world bounds [minX, minY, maxX, maxY] for frustum culling. */
  visibleWorldBounds?: BBox;
  /** Optional entity IDs that receive a priority boost (selected / highlighted). */
  boostedEntityIds?: ReadonlySet<string>;
  /** Extra horizontal padding between label bounding boxes in screen pixels. */
  paddingX?: number;
  /** Extra vertical padding between label bounding boxes in screen pixels. */
  paddingY?: number;
  /** When true, ignores zoom-out filtering (useful for full-map exports). */
  disableZoomFiltering?: boolean;
  /** Optional active theme ID (used for wide-tracked realm display typography in modern-atlas). */
  themeId?: ThemeId;
  /** Enable bottom -> top -> right -> left 4-quadrant fallback on collision (default true). */
  enableFourQuadrant?: boolean;
  /** Optional screen-space exclusion boxes in `screenBox` coordinates (`[screenX - tx, screenY - ty]`),
   *  used to keep labels off the bottom-left compass rose and scale bar. */
  exclusionBoxes?: readonly BBox[];
}

export interface HudExclusionBoxOptions {
  viewport: ViewportTransform;
  safeInsets?: { left?: number; right?: number; top?: number; bottom?: number };
  decorationLayout?: 'bottom-left' | 'corners';
  scaleBarPixelWidth?: number;
}

/**
 * Computes screen-space HUD exclusion boxes (bottom-left compass rose & scale bar,
 * or corner layout equivalents) transformed into `layoutVisibleLabels`'s `screenBox`
 * coordinate frame (`[screenX - tx, screenY - ty]`).
 */
export function computeHudExclusionBoxes(options: HudExclusionBoxOptions): BBox[] {
  const { viewport, safeInsets, decorationLayout = 'bottom-left' } = options;
  const vw = Math.max(1, viewport.viewportWidth);
  const vh = Math.max(1, viewport.viewportHeight);
  const safeLeft = Math.max(0, safeInsets?.left ?? 0);
  const safeRight = Math.max(0, safeInsets?.right ?? 0);
  const safeBottom = Math.max(0, safeInsets?.bottom ?? 0);
  const scaleBarW = Math.max(88, Math.min(184, options.scaleBarPixelWidth ?? 148));
  const tx = Number.isFinite(viewport.tx) ? viewport.tx : 0;
  const ty = Number.isFinite(viewport.ty) ? viewport.ty : 0;

  const toLayoutBox = (x0: number, y0: number, x1: number, y1: number): BBox => [
    x0 - tx,
    y0 - ty,
    x1 - tx,
    y1 - ty,
  ];

  if (decorationLayout === 'corners') {
    return [
      toLayoutBox(
        safeLeft + 16,
        vh - safeBottom - 58,
        safeLeft + 36 + scaleBarW + 18,
        vh - safeBottom + 4,
      ),
      toLayoutBox(
        vw - safeRight - 104,
        vh - safeBottom - 104,
        vw - safeRight - 12,
        vh - safeBottom - 12,
      ),
    ];
  }

  // Default 'bottom-left' layout matching MapCanvasRenderer screen decorations
  const compact = vw < 640;
  const compassR = compact ? 18 : 24;
  const leftMargin = safeLeft + (compact ? 14 : 20);
  const bottomEdge = vh - safeBottom;
  const compassCx = leftMargin + compassR * 1.32 + 4;
  const compassCy = bottomEdge - 16 - compassR * 1.32;
  const compassOuter = compassR * 1.5;
  const scaleStartX = compassCx + compassR * 1.42 + 16;

  const minX = Math.max(0, compassCx - compassOuter - 6);
  const minY = Math.max(0, Math.min(compassCy - compassOuter - 8, bottomEdge - 64));
  const maxX = Math.min(vw, scaleStartX + scaleBarW + 16);
  const maxY = bottomEdge + 6;
  return [toLayoutBox(minX, minY, maxX, maxY)];
}

/**
 * Resolves a strengthened parchment / atlas halo width in CSS screen pixels for
 * overworld cartographic typography so Chinese realm, region, province, and settlement
 * labels remain effortlessly crisp across mountain foothills and coastlines.
 */
export function resolveOverworldLabelHaloWidth(
  style: LabelStyleKind,
  baseHaloWidth: number,
): number {
  const base = Number.isFinite(baseHaloWidth) && baseHaloWidth > 0 ? baseHaloWidth : 3.5;
  switch (style) {
    case 'realm':
      return Math.round(Math.max(base * 1.46, 5.2) * 10) / 10;
    case 'province':
    case 'region':
      return Math.round(Math.max(base * 1.34, 4.7) * 10) / 10;
    case 'capital':
    case 'city':
      return Math.round(Math.max(base * 1.28, 4.5) * 10) / 10;
    default:
      return Math.round(Math.max(base * 1.18, 4.1) * 10) / 10;
  }
}

const STYLE_RANK: Record<LabelStyleKind, number> = {
  realm: 6,
  capital: 5,
  province: 4.5,
  region: 4,
  city: 3,
  annotation: 2,
  water: 1.5,
  town: 1,
};

/**
 * Estimates horizontal text advance width in pixels without DOM Canvas measurement.
 * Distinguishes wide CJK ideographs from narrow Latin glyphs and uppercase tracking.
 */
export function estimateTextWidth(
  text: string,
  fontSize: number,
  uppercase = false,
  letterSpacing = 0,
): number {
  if (!text) return 0;
  const displayed = uppercase ? text.toUpperCase() : text;
  let units = 0;

  for (let i = 0; i < displayed.length; i += 1) {
    const code = displayed.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) {
      // CJK unified ideographs & punctuation
      units += 1.02;
    } else if (code >= 0xff00 && code <= 0xffef) {
      // Full-width forms
      units += 1.0;
    } else if (code === 0x20) {
      units += 0.32;
    } else if (code >= 0x41 && code <= 0x5a) {
      // Latin uppercase
      units += 0.68;
    } else if ('ilI1|.,!;:'.includes(displayed[i])) {
      units += 0.34;
    } else if ('mwMW@'.includes(displayed[i])) {
      units += 0.84;
    } else {
      units += 0.58;
    }
  }

  const spacingTotal = Math.max(0, displayed.length - 1) * letterSpacing;
  return units * fontSize + spacingTotal;
}

/**
 * Returns the vertical world-space offset so settlement labels sit neatly beneath
 * their icons rather than covering the city symbol.
 */
export function getLabelAnchorOffset(
  label: RenderedLabel,
  viewportScale: number,
): Vec2 {
  const safeScale = Math.max(0.25, viewportScale);
  if (label.layer === 'settlements') {
    const iconClearancePx =
      label.style === 'capital' ? 14 : label.style === 'city' ? 11.5 : 9.5;
    return [0, iconClearancePx / safeScale];
  }
  if (label.layer === 'annotations') {
    return [0, 12 / safeScale];
  }
  return [0, 0];
}

/**
 * Computes visual font size in screen pixels for a label at a given zoom level.
 * Keeps labels readable on zoom-out without letting them explode on deep zoom-in.
 */
export function computeScreenFontSize(
  label: RenderedLabel,
  viewportScale: number,
): number {
  const base = Number.isFinite(label.fontSize) && label.fontSize > 0
    ? label.fontSize
    : 12;
  const safeScale = Math.max(0.25, viewportScale);

  if (label.style === 'realm') {
    const scaled = base * Math.pow(safeScale, 0.55);
    return Math.max(11, Math.min(28, scaled));
  }
  if (label.style === 'province') {
    const scaled = base * Math.pow(safeScale, 0.42);
    return Math.max(11, Math.min(20, scaled));
  }
  if (label.style === 'region' || label.style === 'water') {
    const scaled = base * Math.pow(safeScale, 0.45);
    return Math.max(10, Math.min(22, scaled));
  }
  // Settlements & annotations remain crisp and gently grow on zoom-in
  const scaled = base * Math.pow(safeScale, 0.25);
  return Math.max(10, Math.min(18, scaled));
}

/**
 * Computes extra tracking (letter-spacing) in pixels for cartographic display styles.
 * Gives `modern-atlas` realm banners generous grand-strategy letter spacing.
 */
export function getLabelLetterSpacing(
  label: RenderedLabel,
  themeId?: ThemeId,
): number {
  if (label.style === 'realm') {
    return themeId === 'modern-atlas' ? 3.8 : 2.2;
  }
  if (label.style === 'province') {
    return themeId === 'modern-atlas' ? 2.0 : 1.3;
  }
  if (label.style === 'region') {
    return themeId === 'modern-atlas' ? 1.8 : 1.4;
  }
  if (label.style === 'water') return 1.2;
  if (label.style === 'capital') return 0.5;
  return 0.15;
}

function getIconClearancePx(label: RenderedLabel): {
  y: number;
  x: number;
  iconRadius: number;
} {
  if (label.layer === 'settlements') {
    if (label.style === 'capital') {
      return { y: 14, x: 12.5, iconRadius: 7.5 };
    }
    if (label.style === 'city') {
      return { y: 11.5, x: 10.5, iconRadius: 5.5 };
    }
    return { y: 9.5, x: 9, iconRadius: 4.5 };
  }
  if (label.layer === 'annotations') {
    return { y: 12, x: 10.5, iconRadius: 5.5 };
  }
  return { y: 0, x: 0, iconRadius: 0 };
}

function isEligibleAtScale(
  label: RenderedLabel,
  viewportScale: number,
  isBoosted: boolean,
): boolean {
  if (isBoosted) return true;
  const tier = getZoomLodTier(viewportScale);

  // Detail & Region tiers display regular towns, regions, rivers, and annotations
  if (tier === 'detail' || tier === 'region') {
    return true;
  }

  // World tier (`scale < 0.8`): spotlight realm titles, capitals, and high-priority regions;
  // hide secondary province names so macro views stay crisp and uncluttered
  if (label.style === 'province' || label.layer === 'provinces') {
    return false;
  }
  if (label.style === 'realm' || label.style === 'capital') {
    return true;
  }
  if (label.style === 'region') {
    return viewportScale >= 0.45 || label.priority >= 45;
  }
  if (label.style === 'city') {
    return viewportScale >= 0.58 || label.priority >= 74;
  }
  if (label.style === 'annotation') {
    return viewportScale >= 0.68 || label.priority >= 80;
  }
  // Hide rivers (`water`) and minor towns at world overview zoom
  return false;
}

function boxesOverlap(a: BBox, b: BBox): boolean {
  return !(a[2] <= b[0] || a[0] >= b[2] || a[3] <= b[1] || a[1] >= b[3]);
}

function isPointNearBounds(point: Vec2, bounds: BBox, marginWorld: number): boolean {
  return (
    point[0] >= bounds[0] - marginWorld &&
    point[0] <= bounds[2] + marginWorld &&
    point[1] >= bounds[1] - marginWorld &&
    point[1] <= bounds[3] + marginWorld
  );
}

/**
 * Selects and places visible labels using descending priority ordering,
 * 3-tier Zoom LOD filtering, and 4-quadrant (`bottom -> top -> right -> left`)
 * screen-space AABB collision avoidance.
 */
export function layoutVisibleLabels(
  labels: readonly RenderedLabel[],
  viewportScale: number,
  maxLabels = 120,
  options: LabelLayoutOptions = {},
): PositionedLabel[] {
  if (!labels.length || maxLabels <= 0) {
    return [];
  }

  const safeScale = Number.isFinite(viewportScale) && viewportScale > 0
    ? viewportScale
    : 1;
  const padX = options.paddingX ?? 6;
  const padY = options.paddingY ?? 3;
  const boosted = options.boostedEntityIds;
  const visibleBounds = options.visibleWorldBounds;
  const enableFourQuadrant = options.enableFourQuadrant !== false;
  const exclusionBoxes = options.exclusionBoxes;
  const marginWorld = 120 / safeScale;

  interface Candidate {
    label: RenderedLabel;
    isBoosted: boolean;
    effectivePriority: number;
    styleRank: number;
  }

  const candidates: Candidate[] = [];
  for (const label of labels) {
    const trimmed = label.text.trim();
    if (!trimmed) continue;

    if (visibleBounds && !isPointNearBounds(label.position, visibleBounds, marginWorld)) {
      continue;
    }

    const isBoosted = Boolean(boosted?.has(label.entityId));
    if (
      !options.disableZoomFiltering &&
      !isEligibleAtScale(label, safeScale, isBoosted)
    ) {
      continue;
    }

    const basePriority = Number.isFinite(label.priority) ? label.priority : 0;
    candidates.push({
      label,
      isBoosted,
      effectivePriority: isBoosted ? basePriority + 1000 : basePriority,
      styleRank: STYLE_RANK[label.style] ?? 0,
    });
  }

  candidates.sort((a, b) => {
    if (b.effectivePriority !== a.effectivePriority) {
      return b.effectivePriority - a.effectivePriority;
    }
    if (b.styleRank !== a.styleRank) {
      return b.styleRank - a.styleRank;
    }
    if (b.label.fontSize !== a.label.fontSize) {
      return b.label.fontSize - a.label.fontSize;
    }
    return a.label.id.localeCompare(b.label.id);
  });

  // Realm labels are placed before city labels. Reserve the actual point
  // symbols first so a realm name cannot mask a harbour at the head of a bay.
  const majorSymbols: BBox[] = [];
  for (const {label} of candidates) {
    if (label.layer !== 'settlements' || (label.style !== 'capital' && label.style !== 'city')) continue;
    const x = label.position[0]*safeScale, y = label.position[1]*safeScale;
    const r = getIconClearancePx(label).iconRadius + 1;
    majorSymbols.push([x-r, y-r, x+r, y+r]);
  }

  const placed: PositionedLabel[] = [];
  const placedBoxes: BBox[] = [];
  const placedPointIcons: Array<{ sx: number; sy: number; box: BBox }> = [];

  for (const item of candidates) {
    if (placed.length >= maxLabels) break;

    const { label, isBoosted } = item;
    const isPointAnchored =
      label.layer === 'settlements' || label.layer === 'annotations';
    const baseSx = label.position[0] * safeScale;
    const baseSy = label.position[1] * safeScale;

    // Prevent secondary labels whose anchor icon sits almost directly atop an already-placed
    // higher-priority point from spawning confusing detached text.
    if (isPointAnchored && !isBoosted && !label.stationLabel) {
      let coincident = false;
      for (let i = 0; i < placedPointIcons.length; i += 1) {
        const prev = placedPointIcons[i];
        if (Math.hypot(baseSx - prev.sx, baseSy - prev.sy) < 12) {
          coincident = true;
          break;
        }
      }
      if (coincident) continue;
    }

    const computedFontSize = computeScreenFontSize(label, safeScale);
    const letterSpacing = getLabelLetterSpacing(label, options.themeId);
    const estimatedWidth = estimateTextWidth(
      label.text,
      computedFontSize,
      label.uppercase,
      letterSpacing,
    );
    const estimatedHeight = computedFontSize * 1.2;
    const halfW = estimatedWidth * 0.5 + padX * 0.5;
    const halfH = estimatedHeight * 0.5 + padY * 0.5;
    const glyphHalfW = estimatedWidth * 0.5;
    const glyphHalfH = estimatedHeight * 0.5;

    const clearance = getIconClearancePx(label);
    const candidateAnchors: Array<{ quadrant: LabelQuadrant; pos: Vec2 }> = [];

    if (isPointAnchored) {
      const bottomYWorld = clearance.y / safeScale;
      const topYWorld =
        Math.max(clearance.y, clearance.iconRadius + estimatedHeight * 0.5 + 2.5) /
        safeScale;
      const sideXWorld = (clearance.x + estimatedWidth * 0.5 + 2) / safeScale;
      // Canonical 4-quadrant fallback order: bottom -> top -> right -> left
      candidateAnchors.push({
        quadrant: 'bottom',
        pos: [label.position[0], label.position[1] + bottomYWorld],
      });
      if (enableFourQuadrant) {
        candidateAnchors.push(
          {
            quadrant: 'top',
            pos: [label.position[0], label.position[1] - topYWorld],
          },
          {
            quadrant: 'right',
            pos: [label.position[0] + sideXWorld, label.position[1]],
          },
          {
            quadrant: 'left',
            pos: [label.position[0] - sideXWorld, label.position[1]],
          },
        );
      }
    } else {
      candidateAnchors.push({
        quadrant: 'center',
        pos: [label.position[0], label.position[1]],
      });
      if (enableFourQuadrant) {
        // Ensure vertical/horizontal fallback clears same-point larger realm/region boxes (`2 * halfH`+)
        const nudgeY =
          Math.max(estimatedHeight * 1.35 + padY + 3, 28) / safeScale;
        const nudgeX = (estimatedWidth + padX + 6) / safeScale;
        candidateAnchors.push(
          {
            quadrant: 'bottom',
            pos: [label.position[0], label.position[1] + nudgeY],
          },
          {
            quadrant: 'top',
            pos: [label.position[0], label.position[1] - nudgeY],
          },
          {
            quadrant: 'right',
            pos: [label.position[0] + nudgeX, label.position[1]],
          },
          {
            quadrant: 'left',
            pos: [label.position[0] - nudgeX, label.position[1]],
          },
        );
      }
    }

    let chosen: { quadrant: LabelQuadrant; pos: Vec2; box: BBox } | null = null;
    for (let c = 0; c < candidateAnchors.length; c += 1) {
      const cand = candidateAnchors[c];
      const sx = cand.pos[0] * safeScale;
      const sy = cand.pos[1] * safeScale;
      const box: BBox = [sx - halfW, sy - halfH, sx + halfW, sy + halfH];

      let collided = false;
      if (exclusionBoxes && exclusionBoxes.length > 0) {
        for (let i = 0; i < exclusionBoxes.length; i += 1) {
          if (boxesOverlap(box, exclusionBoxes[i])) {
            collided = true;
            break;
          }
        }
      }
      if (!collided) {
        for (let i = 0; i < placedBoxes.length; i += 1) {
          if (boxesOverlap(box, placedBoxes[i])) {
            collided = true;
            break;
          }
        }
      }
      if (!collided && isPointAnchored) {
        const glyphBox: BBox = [
          sx - glyphHalfW,
          sy - glyphHalfH,
          sx + glyphHalfW,
          sy + glyphHalfH,
        ];
        for (let i = 0; i < placedPointIcons.length; i += 1) {
          if (boxesOverlap(glyphBox, placedPointIcons[i].box)) {
            collided = true;
            break;
          }
        }
      }

      if (!collided) {
        const choice = { quadrant: cand.quadrant, pos: cand.pos, box };
        if (label.style === 'realm' && majorSymbols.some(glyph => boxesOverlap(box,glyph))) {
          // Keep the first legal placement if all alternatives hide symbols.
          chosen ??= choice;
          continue;
        }
        chosen = choice;
        break;
      }
    }

    if (chosen) {
      placedBoxes.push(chosen.box);
      if (isPointAnchored && clearance.iconRadius > 0) {
        const ir = clearance.iconRadius;
        placedPointIcons.push({
          sx: baseSx,
          sy: baseSy,
          box: [baseSx - ir, baseSy - ir, baseSx + ir, baseSy + ir],
        });
      }
      placed.push({
        ...label,
        anchorPosition: chosen.pos,
        quadrant: chosen.quadrant,
        computedFontSize,
        estimatedWidth,
        estimatedHeight,
        screenBox: chosen.box,
      });
    }
  }

  return placed;
}
