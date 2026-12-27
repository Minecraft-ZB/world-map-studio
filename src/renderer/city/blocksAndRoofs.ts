/**
 * World Map Studio — City Street Layout — Canvas Pass 6 (3-Tier LOD Buildings, Market Stalls & Botanical Trees)
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  BBox,
  StreetMarketStall,
  StreetTreeDot,
  ThemeTokens,
  Vec2,
} from '../../schema';
import {
  BUILDING_GRID_COLS,
  BUILDING_GRID_ROWS,
  canUseBrowserPath2D,
  ensureLod1FillPathChunks,
  ensureLod1ShadedPathChunks,
  ensureLod1ShadowPathChunks,
  getBuildingDoorway,
  getBuildingFacets,
  getBuildingJitteredPoly,
  getLod1ThemeBuildingCache,
  getPreparedStreetBuildings,
  type StreetCanvasPassContext,
} from './caches';
import { computeTreeCanopySilhouette } from './geometry/featureGeometry';
import { resolveStreetZoomLod } from './geometry/lod';
import { pointInRing } from './geometry/ringMath';
import { canvasBrush, drawRailYards, drawTownHouses } from './engraving';
import { computeRoofTileHatchSegments, derivePitchedRoofColors } from './geometry/roofGeometry';
import {
  CANVAS_PATH_CHUNK,
  clampVal,
  deterministicHash,
  resolveBuildingShadowOffset,
  resolveMutedAwningColor,
  type StreetLayoutPalette,
} from './palette';
import {
  computePolygonCentroid,
  isPointNearClip,
  scalePolygonAboutCenter,
  tracePoly,
  tracePolyOffset,
} from './sharedGeometry';

function drawMarketStallsCanvas(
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

function drawTreesCanvas(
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

  const visible: Array<{
    tree: StreetTreeDot;
    poly: Vec2[];
    shadePoly: Vec2[];
    lightPoly: Vec2[];
    shDx: number;
    shDy: number;
  }> = [];
  for (let i = 0; i < trees.length; i += 1) {
    const t = trees[i];
    if (clipBounds && !isPointNearClip(t.position, clipBounds, 18)) continue;
    const r = Math.max(0.55, Number.isFinite(t.radius) ? t.radius : 3);
    const [tx, ty] = t.position;
    visible.push({
      tree: t,
      poly: computeTreeCanopySilhouette(tx, ty, r * 1.12, i * 17 + 3),
      shadePoly: computeTreeCanopySilhouette(tx + r * 0.22, ty + r * 0.24, r * 0.78, i * 17 + 7),
      lightPoly: computeTreeCanopySilhouette(tx - r * 0.24, ty - r * 0.24, r * 0.62, i * 17 + 11),
      shDx: r * 0.34,
      shDy: r * 0.40,
    });
  }
  if (visible.length === 0) {
    ctx.restore();
    return;
  }

  // Pass 1: Offset soft SE cast ground shadows beneath multi-lobe canopies
  ctx.fillStyle = palette.treeShadow;
  ctx.beginPath();
  let tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    const v = visible[i];
    tracePolyOffset(ctx, v.poly, v.shDx, v.shDy);
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.fill('nonzero');
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.fill('nonzero');

  // Pass 2: Fused hand-drawn dark-moss cluster contour drawn BEFORE fill so overlapping canopies merge into unified cloud clusters!
  const mossOutlineAlpha = lod.isMacroOverview ? 0.44 : 0.52 + 0.14 * lod.hairlineAlpha;
  const mossStrokeW = lod.isMacroOverview
    ? Math.max(0.55, 1.15 * Math.min(unitScale, scaleComp))
    : clampVal(1.35 / safeZoom, 0.14, 0.85);
  ctx.strokeStyle = palette.treeStroke;
  ctx.globalAlpha = mossOutlineAlpha;
  ctx.lineWidth = mossStrokeW;
  ctx.beginPath();
  tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    tracePoly(ctx, visible[i].poly);
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.stroke();
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.stroke();
  ctx.globalAlpha = 1;

  // Pass 3: Muted sage-olive mid-tone canopy fills (erasing internal contour overlaps into a fused cloud silhouette!)
  ctx.fillStyle = palette.treeCanopyMid;
  ctx.beginPath();
  tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    if (visible[i].tree.kind === 'avenue') continue;
    tracePoly(ctx, visible[i].poly);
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
    if (visible[i].tree.kind !== 'avenue') continue;
    tracePoly(ctx, visible[i].poly);
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.fill('nonzero');
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.fill('nonzero');

  // Pass 4: Soft shaded SE foliage volume wash
  ctx.fillStyle = palette.treeCanopyDark;
  ctx.globalAlpha = 0.55;
  ctx.beginPath();
  tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    tracePoly(ctx, visible[i].shadePoly);
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.fill('nonzero');
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.fill('nonzero');
  ctx.globalAlpha = 1;

  // Pass 5: Sunlit NW sage-gold crown highlight lobes
  ctx.fillStyle = palette.treeCanopyLight;
  ctx.beginPath();
  tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    tracePoly(ctx, visible[i].lightPoly);
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.fill('nonzero');
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.fill('nonzero');

  ctx.restore();
}

/** Pass 6: 3-Tier Cartographic LOD buildings, warm market stall awnings, and layered botanical tree clusters. */
export function renderCityBuildingsAndPropsPass(pass: StreetCanvasPassContext): void {
  const {
    ctx,
    layout,
    theme,
    options,
    palette,
    scaleComp,
    viewportScale,
    unitScale,
    isUnderworld,
    hasExplicitTrees,
    lod,
  } = pass;
  // 6. 3-Tier Cartographic LOD Buildings (14,000–26,000+ deep-eave buildings at silky 60 FPS!)
  //    - LOD 1 (`zoom < 1.25`): Borderless muted-solid zone-palette architectural massing + soft
  //      translucent SE cast shadow (`rgba(64, 48, 34, 0.14)`). ZERO dark waffle outlines or ridge noise!
  //    - LOD 2 (`1.25 <= zoom < 3.20`): Smooth alpha fade-in of crisp warm sepia hairlines (`0.35–0.6px`)
  //      delineating wide-eave rowhouses, manor courtyards & L/U wing joints!
  //    - LOD 3 (`zoom >= 3.20` to `24.0`): Full crisp deep-eave craft — dual-slope & 4-slope hipped pitched roofs,
  //      deeper eave-overhang cast + soft contact shadows, hand-drawn ink micro-jitter, tile hatching & doorways!
  const preparedBuildings = getPreparedStreetBuildings(layout);
  const bird = layout.projection==='birdseye' && !isUnderworld && !theme.isDark && theme.id !== 'tracing-overlay';
  if (bird) {
    ctx.save();
    ctx.lineJoin='round';
    drawTownHouses(canvasBrush(ctx),layout,viewportScale,options.clipBounds);
    ctx.restore();
  } else if (preparedBuildings.buildings.length > 0) {
    const clip = options.clipBounds;
    const pad = 6 * unitScale + 2;
    const cMinX = clip ? clip[0] - pad : -Infinity;
    const cMinY = clip ? clip[1] - pad : -Infinity;
    const cMaxX = clip ? clip[2] + pad : Infinity;
    const cMaxY = clip ? clip[3] + pad : Infinity;
    const { buildings, bboxes, tierRanges, allBounds, gridBuckets, gridInvW, gridInvH } = preparedBuildings;
    const isTracingTheme = theme.id === 'tracing-overlay' && !isUnderworld;
    const themeCache = getLod1ThemeBuildingCache(preparedBuildings, palette, theme);

    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    if (lod.isMacroOverview) {
      // ------------------------------------------------------------------
      // LOD 1 · Macro Overview (`zoom < 1.25`): Borderless Warm Massing
      // ------------------------------------------------------------------
      if (canUseBrowserPath2D(ctx)) {
        // Ultra-fast browser Path2D chunk cache with chunk-level frustum culling:
        // zero JS->C++ moveTo/lineTo overhead & zero pan boundary spikes across 26k roofs!
        const shadowChunks = ensureLod1ShadowPathChunks(preparedBuildings);
        ctx.fillStyle = palette.buildingShadow;
        for (let i = 0; i < shadowChunks.length; i += 1) {
          const ch = shadowChunks[i];
          if (clip && (ch.maxX < cMinX || ch.minX > cMaxX || ch.maxY < cMinY || ch.minY > cMaxY)) {
            continue;
          }
          ctx.fill(ch.path, 'nonzero');
        }

        const fillChunks = ensureLod1FillPathChunks(preparedBuildings, themeCache);
        for (let g = 0; g < fillChunks.length; g += 1) {
          ctx.fillStyle = fillChunks[g].color;
          const chunks = fillChunks[g].chunks;
          for (let ci = 0; ci < chunks.length; ci += 1) {
            const ch = chunks[ci];
            if (clip && (ch.maxX < cMinX || ch.minX > cMaxX || ch.maxY < cMinY || ch.minY > cMaxY)) {
              continue;
            }
            ctx.fill(ch.path, 'nonzero');
          }
        }

        // Fill-only borderless SE pitched-roof slope wash (ZERO strokes at LOD 1, crisp 2.5D sunlit/shaded roof ridge!)
        if (!isUnderworld && !isTracingTheme) {
          const shadedChunks = ensureLod1ShadedPathChunks(preparedBuildings);
          ctx.fillStyle = theme.isDark ? 'rgba(8, 10, 18, 0.22)' : 'rgba(58, 38, 22, 0.14)';
          for (let ci = 0; ci < shadedChunks.length; ci += 1) {
            const ch = shadedChunks[ci];
            if (clip && (ch.maxX < cMinX || ch.minX > cMaxX || ch.maxY < cMinY || ch.minY > cMaxY)) {
              continue;
            }
            ctx.fill(ch.path, 'nonzero');
          }
        }

        // Only `tracing-overlay` (whisper-thin technical line) or B1 underworld (crisp carved vault walls) outlines at overview zoom
        if (isTracingTheme || isUnderworld) {
          ctx.strokeStyle = palette.buildingStroke;
          ctx.globalAlpha = isUnderworld ? 0.72 : 0.22;
          ctx.lineWidth = isUnderworld
            ? Math.max(0.45, 0.72 * Math.min(unitScale, scaleComp))
            : Math.max(0.16, 0.24 * unitScale);
          for (let g = 0; g < fillChunks.length; g += 1) {
            const chunks = fillChunks[g].chunks;
            for (let ci = 0; ci < chunks.length; ci += 1) {
              const ch = chunks[ci];
              if (clip && (ch.maxX < cMinX || ch.minX > cMaxX || ch.maxY < cMinY || ch.minY > cMaxY)) {
                continue;
              }
              ctx.stroke(ch.path);
            }
          }
          ctx.globalAlpha = 1;
        }
      } else {
        // Direct chunked Canvas 2D path (used for Node tests & partial-clip LOD 1 views; 0 building strokes!)
        ctx.fillStyle = palette.buildingShadow;
        ctx.beginPath();
        let shCount = 0;
        for (let tIdx = 0; tIdx < 3; tIdx += 1) {
          const tierNum = (tIdx + 1) as 1 | 2 | 3;
          const [rawOx, rawOy] = resolveBuildingShadowOffset(tierNum, unitScale);
          const ox = rawOx * 0.72;
          const oy = rawOy * 0.76;
          const [start, end] = tierRanges[tIdx];
          for (let i = start; i < end; i += 1) {
            if (clip) {
              const base = i * 4;
              if (
                bboxes[base + 2] < cMinX ||
                bboxes[base] > cMaxX ||
                bboxes[base + 3] < cMinY ||
                bboxes[base + 1] > cMaxY
              ) {
                continue;
              }
            }
            tracePolyOffset(ctx, buildings[i].polygon, ox, oy);
            shCount += 1;
            if (shCount >= CANVAS_PATH_CHUNK) {
              ctx.fill('nonzero');
              ctx.beginPath();
              shCount = 0;
            }
          }
        }
        if (shCount > 0) ctx.fill('nonzero');

        for (let gi = 0; gi < themeCache.colorGroups.length; gi += 1) {
          const { color, indices } = themeCache.colorGroups[gi];
          ctx.fillStyle = color;
          ctx.beginPath();
          let fc = 0;
          for (let k = 0; k < indices.length; k += 1) {
            const idx = indices[k];
            if (clip) {
              const base = idx * 4;
              if (
                bboxes[base + 2] < cMinX ||
                bboxes[base] > cMaxX ||
                bboxes[base + 3] < cMinY ||
                bboxes[base + 1] > cMaxY
              ) {
                continue;
              }
            }
            tracePoly(ctx, buildings[idx].polygon);
            fc += 1;
            if (fc >= CANVAS_PATH_CHUNK) {
              ctx.fill('nonzero');
              ctx.beginPath();
              fc = 0;
            }
          }
          if (fc > 0) ctx.fill('nonzero');
        }

        // Fill-only borderless SE pitched-roof slope wash (ZERO strokeCalls at LOD 1; fast-path skips 16k facet clip on headless non-Path2D overview)
        if (!isUnderworld && !isTracingTheme && buildings.length <= 4500) {
          ctx.fillStyle = theme.isDark ? 'rgba(8, 10, 18, 0.22)' : 'rgba(58, 38, 22, 0.14)';
          ctx.beginPath();
          let sc = 0;
          for (let i = 0; i < buildings.length; i += 1) {
            if (clip) {
              const base = i * 4;
              if (
                bboxes[base + 2] < cMinX ||
                bboxes[base] > cMaxX ||
                bboxes[base + 3] < cMinY ||
                bboxes[base + 1] > cMaxY
              ) {
                continue;
              }
            }
            const facets = getBuildingFacets(preparedBuildings, i, false);
            if (facets.shadedPoly && facets.shadedPoly.length >= 3) {
              tracePoly(ctx, facets.shadedPoly);
              sc += 1;
            }
            if (facets.extraParts) {
              for (let k = 0; k < facets.extraParts.length; k += 1) {
                const ep = facets.extraParts[k].shadedPoly;
                if (ep && ep.length >= 3) {
                  tracePoly(ctx, ep);
                  sc += 1;
                }
              }
            }
            if (sc >= CANVAS_PATH_CHUNK) {
              ctx.fill('nonzero');
              ctx.beginPath();
              sc = 0;
            }
          }
          if (sc > 0) ctx.fill('nonzero');
        }

        // Only `tracing-overlay` (whisper-thin technical line) or B1 underworld (crisp carved vault walls) outlines at overview zoom
        if (isTracingTheme || isUnderworld) {
          ctx.strokeStyle = palette.buildingStroke;
          ctx.globalAlpha = isUnderworld ? 0.72 : 0.22;
          ctx.lineWidth = isUnderworld
            ? Math.max(0.45, 0.72 * Math.min(unitScale, scaleComp))
            : Math.max(0.16, 0.24 * unitScale);
          ctx.beginPath();
          let trc = 0;
          for (let i = 0; i < buildings.length; i += 1) {
            if (clip) {
              const base = i * 4;
              if (
                bboxes[base + 2] < cMinX ||
                bboxes[base] > cMaxX ||
                bboxes[base + 3] < cMinY ||
                bboxes[base + 1] > cMaxY
              ) {
                continue;
              }
            }
            tracePoly(ctx, buildings[i].polygon);
            trc += 1;
            if (trc >= CANVAS_PATH_CHUNK) {
              ctx.stroke();
              ctx.beginPath();
              trc = 0;
            }
          }
          if (trc > 0) ctx.stroke();
          ctx.globalAlpha = 1;
        }
      }
    } else {
      // ------------------------------------------------------------------
      // LOD 2 (`1.25 <= zoom < 3.20`) & LOD 3 (`zoom >= 3.20` to `24.0`)
      // ------------------------------------------------------------------
      const visibleByTier: [number[], number[], number[]] = [[], [], []];
      let visibleTotal = 0;
      const t1End = tierRanges[0][1];
      const t2End = tierRanges[1][1];

      if (clip && gridBuckets) {
        const cx0 = clampVal(Math.floor((cMinX - allBounds[0]) * gridInvW), 0, BUILDING_GRID_COLS - 1);
        const cx1 = clampVal(Math.floor((cMaxX - allBounds[0]) * gridInvW), 0, BUILDING_GRID_COLS - 1);
        const cy0 = clampVal(Math.floor((cMinY - allBounds[1]) * gridInvH), 0, BUILDING_GRID_ROWS - 1);
        const cy1 = clampVal(Math.floor((cMaxY - allBounds[1]) * gridInvH), 0, BUILDING_GRID_ROWS - 1);
        const queriedCells = (cx1 - cx0 + 1) * (cy1 - cy0 + 1);
        if (queriedCells < BUILDING_GRID_COLS * BUILDING_GRID_ROWS * 0.72) {
          preparedBuildings.stampCounter += 1;
          if (preparedBuildings.stampCounter >= 0xfffffff0) {
            preparedBuildings.visitStamp.fill(0);
            preparedBuildings.stampCounter = 1;
          }
          const stamp = preparedBuildings.stampCounter;
          const visitStamp = preparedBuildings.visitStamp;
          for (let gy = cy0; gy <= cy1; gy += 1) {
            const rowOff = gy * BUILDING_GRID_COLS;
            for (let gx = cx0; gx <= cx1; gx += 1) {
              const cell = gridBuckets[rowOff + gx];
              for (let k = 0; k < cell.length; k += 1) {
                const idx = cell[k];
                if (visitStamp[idx] === stamp) continue;
                visitStamp[idx] = stamp;
                const base = idx * 4;
                if (
                  bboxes[base + 2] < cMinX ||
                  bboxes[base] > cMaxX ||
                  bboxes[base + 3] < cMinY ||
                  bboxes[base + 1] > cMaxY
                ) {
                  continue;
                }
                const tIdx = idx < t1End ? 0 : idx < t2End ? 1 : 2;
                visibleByTier[tIdx].push(idx);
                visibleTotal += 1;
              }
            }
          }
        } else {
          for (let tIdx = 0; tIdx < 3; tIdx += 1) {
            const [start, end] = tierRanges[tIdx];
            const bucket = visibleByTier[tIdx];
            for (let i = start; i < end; i += 1) {
              const base = i * 4;
              if (
                bboxes[base + 2] < cMinX ||
                bboxes[base] > cMaxX ||
                bboxes[base + 3] < cMinY ||
                bboxes[base + 1] > cMaxY
              ) {
                continue;
              }
              bucket.push(i);
              visibleTotal += 1;
            }
          }
        }
      } else {
        for (let tIdx = 0; tIdx < 3; tIdx += 1) {
          const [start, end] = tierRanges[tIdx];
          const bucket = visibleByTier[tIdx];
          for (let i = start; i < end; i += 1) {
            if (clip) {
              const base = i * 4;
              if (
                bboxes[base + 2] < cMinX ||
                bboxes[base] > cMaxX ||
                bboxes[base + 3] < cMinY ||
                bboxes[base + 1] > cMaxY
              ) {
                continue;
              }
            }
            bucket.push(i);
            visibleTotal += 1;
          }
        }
      }

      if (visibleTotal > 0) {
        const useJitter = lod.isStreetLevel;
        const polyAt = (idx: number): Vec2[] =>
          useJitter ? getBuildingJitteredPoly(preparedBuildings, idx) : buildings[idx].polygon;

        // 1. Chunked deep-eave SE cast drop shadows (eliminates Blink O(N^2) closePath() stall!)
        ctx.fillStyle = palette.buildingShadow;
        ctx.beginPath();
        let shCount = 0;
        for (let tIdx = 0; tIdx < 3; tIdx += 1) {
          const tierNum = (tIdx + 1) as 1 | 2 | 3;
          const [ox, oy] = resolveBuildingShadowOffset(tierNum, unitScale);
          const shScale = lod.isStreetLevel ? 1.04 : 0.8;
          const indices = visibleByTier[tIdx];
          for (let k = 0; k < indices.length; k += 1) {
            tracePolyOffset(ctx, polyAt(indices[k]), ox * shScale, oy * shScale);
            shCount += 1;
            if (shCount >= CANVAS_PATH_CHUNK) {
              ctx.fill('nonzero');
              ctx.beginPath();
              shCount = 0;
            }
          }
        }
        if (shCount > 0) ctx.fill('nonzero');

        // 1b. LOD 3 (`zoom >= 3.20`): soft tight SE eave-underhang contact shadows grounding deep eaves
        if (lod.isStreetLevel) {
          ctx.fillStyle = palette.buildingContactShadow;
          ctx.beginPath();
          let csCount = 0;
          for (let tIdx = 0; tIdx < 3; tIdx += 1) {
            const tierNum = (tIdx + 1) as 1 | 2 | 3;
            const [ox, oy] = resolveBuildingShadowOffset(tierNum, unitScale);
            const cOx = ox * 0.36;
            const cOy = oy * 0.4;
            const indices = visibleByTier[tIdx];
            for (let k = 0; k < indices.length; k += 1) {
              tracePolyOffset(ctx, polyAt(indices[k]), cOx, cOy);
              csCount += 1;
              if (csCount >= CANVAS_PATH_CHUNK) {
                ctx.fill('nonzero');
                ctx.beginPath();
                csCount = 0;
              }
            }
          }
          if (csCount > 0) ctx.fill('nonzero');
        }

        const ridgeW = clampVal(0.62 / viewportScale, 0.026, 0.34);
        // Subterranean B1 chambers use flat vaulted stone masonry (zero surface pitched gable slopes or ridges!)
        const showShadedFacets = !isUnderworld && lod.detailAlpha > 0.04;
        const showFullStreetCraft = lod.isStreetLevel;
        const { colorTable, colorIdByBldg } = themeCache;

        for (let tIdx = 0; tIdx < 3; tIdx += 1) {
          const indices = visibleByTier[tIdx];
          if (indices.length === 0) continue;
          const tierNum = (tIdx + 1) as 1 | 2 | 3;

          const litGroups = new Map<string, number[]>();
          const shadedGroups = new Map<string, number[]>();
          const crestGroups = new Map<string, number[]>();
          const strokeGroups = new Map<string, number[]>();

          for (let k = 0; k < indices.length; k += 1) {
            const idx = indices[k];
            const b = buildings[idx];
            const baseRoof = colorTable[colorIdByBldg[idx]];
            const shades = showShadedFacets
              ? derivePitchedRoofColors(baseRoof, theme.id, isUnderworld)
              : null;
            const fillColor = shades && showFullStreetCraft ? shades.lit : baseRoof;

            let litArr = litGroups.get(fillColor);
            if (!litArr) {
              litArr = [];
              litGroups.set(fillColor, litArr);
            }
            litArr.push(idx);

            if (showShadedFacets && shades) {
              const f = getBuildingFacets(preparedBuildings, idx, useJitter);
              if (
                (f.shadedPoly && f.shadedPoly.length >= 3) ||
                (f.extraParts && f.extraParts.length > 0)
              ) {
                let shArr = shadedGroups.get(shades.shaded);
                if (!shArr) {
                  shArr = [];
                  shadedGroups.set(shades.shaded, shArr);
                }
                shArr.push(idx);
              }
              if (showFullStreetCraft && (f.ridge || (f.extraParts && f.extraParts.length > 0))) {
                let crArr = crestGroups.get(shades.crest);
                if (!crArr) {
                  crArr = [];
                  crestGroups.set(shades.crest, crArr);
                }
                crArr.push(idx);
              }
            }

            const strokeColor = isUnderworld
              ? tierNum === 3
                ? '#9eb2cc'
                : palette.buildingStroke
              : theme.id === 'dark-tactical' && (tierNum === 3 || b.ringRole === 'palace')
                ? '#c8a86b'
                : palette.buildingStroke;
            let stArr = strokeGroups.get(strokeColor);
            if (!stArr) {
              stArr = [];
              strokeGroups.set(strokeColor, stArr);
            }
            stArr.push(idx);
          }

          // Chunked sunlit NW base roof fills
          for (const [color, group] of litGroups.entries()) {
            ctx.fillStyle = color;
            ctx.beginPath();
            let lc = 0;
            for (let k = 0; k < group.length; k += 1) {
              tracePoly(ctx, polyAt(group[k]));
              lc += 1;
              if (lc >= CANVAS_PATH_CHUNK) {
                ctx.fill('nonzero');
                ctx.beginPath();
                lc = 0;
              }
            }
            if (lc > 0) ctx.fill('nonzero');
          }

          // Chunked SE shaded pitched roof slope facets (fades smoothly from upper LOD 2 -> full LOD 3!)
          if (showShadedFacets && shadedGroups.size > 0) {
            ctx.globalAlpha = showFullStreetCraft ? 1 : lod.detailAlpha * 0.85;
            for (const [color, group] of shadedGroups.entries()) {
              ctx.fillStyle = color;
              ctx.beginPath();
              let sc = 0;
              for (let k = 0; k < group.length; k += 1) {
                const fg = getBuildingFacets(preparedBuildings, group[k], useJitter);
                if (fg.shadedPoly && fg.shadedPoly.length >= 3) {
                  tracePoly(ctx, fg.shadedPoly);
                  sc += 1;
                }
                if (fg.extraParts) {
                  for (let ep = 0; ep < fg.extraParts.length; ep += 1) {
                    const esp = fg.extraParts[ep].shadedPoly;
                    if (esp && esp.length >= 3) {
                      tracePoly(ctx, esp);
                      sc += 1;
                    }
                  }
                }
                if (sc >= CANVAS_PATH_CHUNK) {
                  ctx.fill('nonzero');
                  ctx.beginPath();
                  sc = 0;
                }
              }
              if (sc > 0) ctx.fill('nonzero');
            }
            ctx.globalAlpha = 1;
          }

          // LOD 3 (`zoom >= 3.20`): chunked 4-slope hipped roof corner creases + strictly polygon-clamped tile hatch
          // (Suppressed on subterranean B1 chambers — drawn as flat vaulted stone recesses instead!)
          if (showFullStreetCraft && !isUnderworld) {
            ctx.strokeStyle =
              isUnderworld || theme.id === 'dark-tactical'
                ? 'rgba(12, 10, 18, 0.32)'
                : 'rgba(72, 50, 30, 0.24)';
            ctx.lineWidth = clampVal(0.45 / viewportScale, 0.02, 0.22);
            ctx.beginPath();
            const hatchMin = (lod.isUltraMicro ? 2.1 : 3.2) * Math.max(0.5, unitScale);
            const hatchUs = Math.max(0.5, unitScale);
            const hatchStep = (lod.isUltraMicro ? 2.1 : 4.2) * hatchUs;
            const hatchMaxSteps = lod.isUltraMicro ? 9 : 5;
            const addRoofHatch = (
              r: readonly [Vec2, Vec2],
              shadedPoly: readonly Vec2[],
              boundPoly: readonly Vec2[],
              rawPoly: readonly Vec2[],
            ): void => {
              const segs = computeRoofTileHatchSegments(r, shadedPoly, boundPoly, {
                rawPoly,
                minRidgeLen: hatchMin,
                stepSpacing: hatchStep,
                maxSteps: hatchMaxSteps,
                maxHatchLen: 2.4 * hatchUs,
                ridgeLenFraction: 0.22,
              });
              for (let s = 0; s < segs.length; s += 1) {
                ctx.moveTo(segs[s][0][0], segs[s][0][1]);
                ctx.lineTo(segs[s][1][0], segs[s][1][1]);
              }
            };
            let hc = 0;
            for (let k = 0; k < indices.length; k += 1) {
              const bIdx = indices[k];
              const boundPoly = polyAt(bIdx);
              const rawPoly = buildings[bIdx].polygon;
              const fh = getBuildingFacets(preparedBuildings, bIdx, useJitter);
              if (fh.shadedPoly && fh.ridge) {
                addRoofHatch(fh.ridge, fh.shadedPoly, boundPoly, rawPoly);
              }
              if (fh.hipLines) {
                for (let hi = 0; hi < fh.hipLines.length; hi += 1) {
                  const hl = fh.hipLines[hi];
                  ctx.moveTo(hl[0][0], hl[0][1]);
                  ctx.lineTo(hl[1][0], hl[1][1]);
                }
              }
              if (fh.extraParts) {
                for (let ep = 0; ep < fh.extraParts.length; ep += 1) {
                  const part = fh.extraParts[ep];
                  if (part.shadedPoly && part.ridge) {
                    addRoofHatch(part.ridge, part.shadedPoly, boundPoly, rawPoly);
                  }
                }
              }
              hc += 1;
              if (hc >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                hc = 0;
              }
            }
            if (hc > 0) ctx.stroke();

            // Chunked crisp sunlit roof ridge crest lines
            ctx.lineWidth = ridgeW;
            for (const [color, group] of crestGroups.entries()) {
              ctx.strokeStyle = color;
              ctx.beginPath();
              let cc = 0;
              for (let k = 0; k < group.length; k += 1) {
                const fg = getBuildingFacets(preparedBuildings, group[k], useJitter);
                if (fg.ridge) {
                  ctx.moveTo(fg.ridge[0][0], fg.ridge[0][1]);
                  ctx.lineTo(fg.ridge[1][0], fg.ridge[1][1]);
                }
                if (fg.extraParts) {
                  for (let ep = 0; ep < fg.extraParts.length; ep += 1) {
                    const er = fg.extraParts[ep].ridge;
                    if (er) {
                      ctx.moveTo(er[0][0], er[0][1]);
                      ctx.lineTo(er[1][0], er[1][1]);
                    }
                  }
                }
                cc += 1;
                if (cc >= CANVAS_PATH_CHUNK) {
                  ctx.stroke();
                  ctx.beginPath();
                  cc = 0;
                }
              }
              if (cc > 0) ctx.stroke();
            }
          }

          // Chunked compound L/U-shape wing valley seams (visible in LOD 2 & LOD 3)
          {
            let seamStarted = false;
            let smCount = 0;
            for (let k = 0; k < indices.length; k += 1) {
              const idx = indices[k];
              if (buildings[idx].polygon.length < 5) continue;
              const sm = getBuildingFacets(preparedBuildings, idx, useJitter).seams;
              if (!sm || sm.length === 0) continue;
              if (!seamStarted) {
                ctx.strokeStyle =
                  isUnderworld || theme.id === 'dark-tactical'
                    ? 'rgba(18, 16, 26, 0.42)'
                    : 'rgba(84, 58, 36, 0.34)';
                ctx.globalAlpha = lod.hairlineAlpha;
                ctx.lineWidth = Math.max(0.03, ridgeW * 0.78);
                ctx.beginPath();
                seamStarted = true;
              }
              for (let s = 0; s < sm.length; s += 1) {
                ctx.moveTo(sm[s][0][0], sm[s][0][1]);
                ctx.lineTo(sm[s][1][0], sm[s][1][1]);
              }
              smCount += 1;
              if (smCount >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                smCount = 0;
              }
            }
            if (seamStarted) {
              if (smCount > 0) ctx.stroke();
              ctx.globalAlpha = 1;
            }
          }

          // Chunked ultra-fine warm sepia ink hairlines (73x faster in Blink Canvas2D!)
          const targetCssPx = showFullStreetCraft
            ? tierNum === 3
              ? 0.82
              : tierNum === 2
                ? 0.7
                : 0.6
            : tierNum === 3
              ? 0.56
              : tierNum === 2
                ? 0.46
                : 0.38;
          const outlineW = clampVal(targetCssPx / viewportScale, 0.028, 0.38);
          ctx.lineWidth = outlineW;
          ctx.globalAlpha = showFullStreetCraft ? 0.82 : 0.68 * lod.hairlineAlpha;
          for (const [strokeColor, group] of strokeGroups.entries()) {
            ctx.strokeStyle = strokeColor;
            ctx.beginPath();
            let oc = 0;
            for (let k = 0; k < group.length; k += 1) {
              tracePoly(ctx, polyAt(group[k]));
              oc += 1;
              if (oc >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                oc = 0;
              }
            }
            if (oc > 0) ctx.stroke();
          }
          ctx.globalAlpha = 1;

          // LOD 3 (`zoom >= 3.20`): vaulted subterranean stone recess on B1, OR sunlit NW eave highlight + doorway ticks on surface!
          if (showFullStreetCraft && isUnderworld && indices.length <= 2800) {
            ctx.strokeStyle = palette.buildingRidge;
            ctx.lineWidth = Math.max(0.025, outlineW * 0.72);
            ctx.beginPath();
            let vc = 0;
            for (let k = 0; k < indices.length; k += 1) {
              const ring = polyAt(indices[k]);
              if (ring.length < 3) continue;
              const [rcx, rcy] = computePolygonCentroid(ring);
              tracePoly(ctx, scalePolygonAboutCenter(ring, rcx, rcy, 0.78));
              vc += 1;
              if (vc >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                vc = 0;
              }
            }
            if (vc > 0) ctx.stroke();
          } else if (showFullStreetCraft && indices.length <= 2800) {
            const rimInset = outlineW * 1.2;
            ctx.strokeStyle =
              isUnderworld || theme.id === 'dark-tactical'
                ? 'rgba(226, 232, 240, 0.24)'
                : 'rgba(255, 248, 228, 0.48)';
            ctx.lineWidth = Math.max(0.022, outlineW * 0.68);
            ctx.beginPath();
            let ec = 0;
            for (let k = 0; k < indices.length; k += 1) {
              const ring = polyAt(indices[k]);
              const rn = ring.length;
              if (rn < 3) continue;
              let area2 = 0;
              for (let v = 0; v < rn; v += 1) {
                const pa = ring[v];
                const pb = ring[(v + 1) % rn];
                area2 += pa[0] * pb[1] - pb[0] * pa[1];
              }
              const outSign = area2 >= 0 ? 1 : -1;
              for (let v = 0; v < rn; v += 1) {
                const pa = ring[v];
                const pb = ring[(v + 1) % rn];
                const ex = pb[0] - pa[0];
                const ey = pb[1] - pa[1];
                const eLen = Math.hypot(ex, ey);
                if (eLen < 1.2) continue;
                const onx = (ey / eLen) * outSign;
                const ony = (-ex / eLen) * outSign;
                if (-(onx + ony) * Math.SQRT1_2 < 0.5) continue;
                ctx.moveTo(pa[0] - onx * rimInset, pa[1] - ony * rimInset);
                ctx.lineTo(pb[0] - onx * rimInset, pb[1] - ony * rimInset);
              }
              ec += 1;
              if (ec >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                ec = 0;
              }
            }
            if (ec > 0) ctx.stroke();

            // Crisp architectural doorway / stoop entrance ticks on street-level houses
            ctx.strokeStyle =
              isUnderworld || theme.id === 'dark-tactical'
                ? 'rgba(220, 196, 146, 0.55)'
                : 'rgba(72, 50, 32, 0.62)';
            ctx.lineWidth = Math.max(0.03, outlineW * 1.15);
            ctx.beginPath();
            let dc = 0;
            for (let k = 0; k < indices.length; k += 1) {
              const door = getBuildingDoorway(preparedBuildings, indices[k], useJitter);
              if (!door) continue;
              ctx.moveTo(door[0][0], door[0][1]);
              ctx.lineTo(door[1][0], door[1][1]);
              dc += 1;
              if (dc >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                dc = 0;
              }
            }
            if (dc > 0) ctx.stroke();

            // Ultra-micro (>= 550%–600%+) roof craft: strictly polygon-clamped chimneys & sunlit NW dormers (0 overhang, nonzero fill rule only)
            if (lod.isUltraMicro) {
              const umAlpha = lod.ultraMicroAlpha;
              const chimneyFill =
                theme.id === 'dark-tactical'
                  ? 'rgba(206, 184, 142, 0.72)'
                  : 'rgba(118, 92, 68, 0.76)';
              const chimneyCap =
                theme.id === 'dark-tactical'
                  ? 'rgba(42, 38, 52, 0.85)'
                  : 'rgba(66, 48, 34, 0.82)';
              const dormerHighlight =
                theme.id === 'dark-tactical'
                  ? 'rgba(235, 224, 198, 0.42)'
                  : 'rgba(255, 250, 236, 0.64)';
              const halfCh = clampVal(0.24 * Math.max(0.5, unitScale), 0.1, 0.26);
              const dormerW = clampVal(0.42 * Math.max(0.5, unitScale), 0.16, 0.46);
              const dormerH = clampVal(0.28 * Math.max(0.5, unitScale), 0.12, 0.32);

              ctx.save();
              ctx.globalAlpha = umAlpha;
              ctx.fillStyle = chimneyFill;
              ctx.beginPath();
              let chCount = 0;
              const chimneyCenters: Array<[number, number, number, number]> = [];
              const dormerLines: Array<[Vec2, Vec2, Vec2]> = [];

              for (let k = 0; k < indices.length; k += 1) {
                const bIdx = indices[k];
                const b = buildings[bIdx];
                const bh = deterministicHash(b.id || `b_${bIdx}`);
                if ((bh & 3) === 3) continue; // ~75% of visible roofs carry chimney/dormer craft
                const boundPoly = polyAt(bIdx);
                const rawPoly = b.polygon;
                const fg = getBuildingFacets(preparedBuildings, bIdx, useJitter);
                if (!fg.ridge) continue;
                const r0 = fg.ridge[0];
                const r1 = fg.ridge[1];
                const rdx = r1[0] - r0[0];
                const rdy = r1[1] - r0[1];
                const rLen = Math.hypot(rdx, rdy);
                if (rLen < 1.1) continue;
                const ux = rdx / rLen;
                const uy = rdy / rLen;
                let nx = -uy;
                let ny = ux;
                // Orient (nx, ny) toward sunlit NW slope (-0.707, -0.707) for dormers, SE for chimneys
                if ((nx + ny) * Math.SQRT1_2 > 0) {
                  nx = -nx;
                  ny = -ny;
                }

                // Masonry chimney placed along upper SE slope near 28% or 72% of ridge
                const tCh = (bh & 4) === 0 ? 0.3 : 0.7;
                const chX = r0[0] + rdx * tCh - nx * halfCh * 1.15;
                const chY = r0[1] + rdy * tCh - ny * halfCh * 1.15;
                const c0: Vec2 = [chX - ux * halfCh - nx * halfCh, chY - uy * halfCh - ny * halfCh];
                const c1: Vec2 = [chX + ux * halfCh - nx * halfCh, chY + uy * halfCh - ny * halfCh];
                const c2: Vec2 = [chX + ux * halfCh + nx * halfCh, chY + uy * halfCh + ny * halfCh];
                const c3: Vec2 = [chX - ux * halfCh + nx * halfCh, chY - uy * halfCh + ny * halfCh];
                if (
                  pointInRing(c0, boundPoly) &&
                  pointInRing(c1, boundPoly) &&
                  pointInRing(c2, boundPoly) &&
                  pointInRing(c3, boundPoly) &&
                  pointInRing(c0, rawPoly) &&
                  pointInRing(c1, rawPoly) &&
                  pointInRing(c2, rawPoly) &&
                  pointInRing(c3, rawPoly)
                ) {
                  ctx.moveTo(c0[0], c0[1]);
                  ctx.lineTo(c1[0], c1[1]);
                  ctx.lineTo(c2[0], c2[1]);
                  ctx.lineTo(c3[0], c3[1]);
                  ctx.closePath();
                  chimneyCenters.push([chX, chY, halfCh * 0.42, 0]);
                  chCount += 1;
                  if (chCount >= CANVAS_PATH_CHUNK) {
                    ctx.fill('nonzero');
                    ctx.beginPath();
                    chCount = 0;
                  }
                }

                // Sunlit NW gable dormer accent on multi-story / wider roofs
                if (rLen >= 1.8 && (tierNum >= 2 || (bh & 8) === 0)) {
                  const tDm = (bh & 4) === 0 ? 0.62 : 0.38;
                  const dmX = r0[0] + rdx * tDm + nx * dormerH * 1.35;
                  const dmY = r0[1] + rdy * tDm + ny * dormerH * 1.35;
                  const dL: Vec2 = [dmX - ux * dormerW * 0.5, dmY - uy * dormerW * 0.5];
                  const dR: Vec2 = [dmX + ux * dormerW * 0.5, dmY + uy * dormerW * 0.5];
                  const dPeak: Vec2 = [dmX + nx * dormerH * 0.7, dmY + ny * dormerH * 0.7];
                  if (
                    pointInRing(dL, boundPoly) &&
                    pointInRing(dR, boundPoly) &&
                    pointInRing(dPeak, boundPoly) &&
                    pointInRing(dL, rawPoly) &&
                    pointInRing(dR, rawPoly) &&
                    pointInRing(dPeak, rawPoly)
                  ) {
                    dormerLines.push([dL, dPeak, dR]);
                  }
                }
              }
              if (chCount > 0) ctx.fill('nonzero');

              if (chimneyCenters.length > 0) {
                ctx.fillStyle = chimneyCap;
                ctx.beginPath();
                let cc2 = 0;
                for (let ci = 0; ci < chimneyCenters.length; ci += 1) {
                  const [x0, y0, cr] = chimneyCenters[ci];
                  ctx.moveTo(x0 + cr, y0);
                  ctx.arc(x0, y0, cr, 0, Math.PI * 2);
                  cc2 += 1;
                  if (cc2 >= CANVAS_PATH_CHUNK) {
                    ctx.fill('nonzero');
                    ctx.beginPath();
                    cc2 = 0;
                  }
                }
                if (cc2 > 0) ctx.fill('nonzero');
              }

              if (dormerLines.length > 0) {
                ctx.strokeStyle = dormerHighlight;
                ctx.lineWidth = Math.max(0.025, outlineW * 0.9);
                ctx.beginPath();
                let dlc = 0;
                for (let di = 0; di < dormerLines.length; di += 1) {
                  const [a, pk, c] = dormerLines[di];
                  ctx.moveTo(a[0], a[1]);
                  ctx.lineTo(pk[0], pk[1]);
                  ctx.lineTo(c[0], c[1]);
                  dlc += 1;
                  if (dlc >= CANVAS_PATH_CHUNK) {
                    ctx.stroke();
                    ctx.beginPath();
                    dlc = 0;
                  }
                }
                if (dlc > 0) ctx.stroke();
              }
              ctx.restore();
            }
          }
        }
      }
    }
    ctx.restore();
  }

  drawRailYards(canvasBrush(ctx),layout,bird);
  // 6c. Restrained warm market stall awnings (`marketStalls`)
  if (layout.marketStalls && layout.marketStalls.length > 0) {
    drawMarketStallsCanvas(
      ctx,
      layout.marketStalls,
      palette,
      theme,
      scaleComp,
      options.clipBounds,
      viewportScale,
    );
  }

  // 6d. Layered botanical park / avenue / grove tree clusters (`trees`)
  if (hasExplicitTrees && layout.trees) {
    drawTreesCanvas(
      ctx,
      layout.trees,
      palette,
      scaleComp,
      options.clipBounds,
      unitScale,
      viewportScale,
    );
  }

}
