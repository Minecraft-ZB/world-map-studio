/**
 * World Map Studio — City Street Layout — Canvas Pass 1 & 2 (Farms, Suburbs, District Blocks & Citadel Plinths)
 *
 * Pure TypeScript, zero React dependencies.
 */

import type { StreetBlockZone, ThemeTokens } from '../../schema';
import type { StreetCanvasPassContext } from './caches';
import {
  computeFarmFurrowControl,
  computeFarmHedgerowDots,
  computeFarmOrchardTrees,
  computeFarmsteadBuildings,
  computeTreeCanopySilhouette,
} from './geometry/featureGeometry';
import { buildLandmarkPrecinctDetails } from './geometry/landmarkPlans';
import { computePitchedRoofFacets } from './geometry/roofGeometry';
import { blendHexColors, CLASSICAL_SERIF_FONT } from './geometry/lod';
import { jitterClosedRing, pointInRing } from './geometry/ringMath';
import {
  CANVAS_PATH_CHUNK,
  clampVal,
  deterministicHash,
  resolveCitadelPlinthStyle,
  resolveLandmarkColors,
  resolveZoneBlockFill,
  type StreetLayoutPalette,
} from './palette';
import {
  computeCitadelPlinthGeometry,
  computeFarmFurrows,
  computeParkTreeDots,
  computePolygonBounds,
  computePolygonCentroid,
  isCitadelPlinthBlock,
  isPolyNearClip,
  isSoftVillageYardBlock,
  tracePoly,
  tracePolyOffset,
} from './sharedGeometry';

function drawCitadelPlinthBlockCanvas(
  ctx: CanvasRenderingContext2D,
  blk: StreetBlockZone,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  unitScale: number,
  scaleComp: number,
): void {
  if (blk.polygon.length < 3) return;
  const style = resolveCitadelPlinthStyle(palette, theme);
  const geom = computeCitadelPlinthGeometry(blk.polygon, unitScale);
  const shX = 3.6 * unitScale;
  const shY = 4.2 * unitScale;

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // 1. Elevated bevel drop shadow
  ctx.beginPath();
  tracePolyOffset(ctx, blk.polygon, shX, shY);
  ctx.fillStyle = style.shadow;
  ctx.fill('nonzero');

  // 2. Outer stone retaining foundation slab
  ctx.beginPath();
  tracePoly(ctx, blk.polygon);
  ctx.fillStyle = style.baseFill;
  ctx.fill('nonzero');

  // 3. Retaining wall batter hachure ticks around outer plinth slope
  if (geom.batterTicks.length > 0) {
    ctx.strokeStyle = style.hatchStroke;
    ctx.lineWidth = Math.max(0.42, 0.85 * Math.min(unitScale, scaleComp));
    ctx.beginPath();
    for (let i = 0; i < geom.batterTicks.length; i += 1) {
      const tk = geom.batterTicks[i];
      ctx.moveTo(tk[0][0], tk[0][1]);
      ctx.lineTo(tk[1][0], tk[1][1]);
    }
    ctx.stroke();
  }

  // 4. Stepped upper terrace masonry cap
  ctx.beginPath();
  tracePoly(ctx, geom.innerStep);
  ctx.fillStyle = style.stepFill;
  ctx.fill('nonzero');

  // 5. Delicate carved limestone ashlar course lines clipped cleanly inside upper cap
  if (geom.ashlarCourses.length > 0) {
    ctx.strokeStyle = style.hatchStroke;
    ctx.lineWidth = Math.max(0.32, 0.62 * Math.min(unitScale, scaleComp));
    ctx.beginPath();
    for (let i = 0; i < geom.ashlarCourses.length; i += 1) {
      const seg = geom.ashlarCourses[i];
      ctx.moveTo(seg[0][0], seg[0][1]);
      ctx.lineTo(seg[1][0], seg[1][1]);
    }
    ctx.stroke();
  }

  // 6. Crisp stepped inner masonry contour & subtle capstone hairline
  ctx.beginPath();
  tracePoly(ctx, geom.innerStep);
  ctx.strokeStyle = style.innerStroke;
  ctx.lineWidth = Math.max(0.55, 1.15 * Math.min(unitScale, scaleComp));
  ctx.stroke();

  ctx.beginPath();
  tracePoly(ctx, geom.capRing);
  ctx.strokeStyle = style.innerStroke;
  ctx.globalAlpha = 0.44;
  ctx.lineWidth = Math.max(0.35, 0.72 * Math.min(unitScale, scaleComp));
  ctx.stroke();
  ctx.globalAlpha = 1;

  // 7. Outer carved retaining wall border
  ctx.beginPath();
  tracePoly(ctx, blk.polygon);
  ctx.strokeStyle = style.outerStroke;
  ctx.lineWidth = Math.max(0.85, 1.75 * Math.min(unitScale, scaleComp));
  ctx.stroke();

  // 8. Subtle architectural foundation caption
  if (geom.minSpan >= 28 * unitScale) {
    const label = (blk.name && blk.name.trim()) || '二层台地石砌基座';
    const fontSize = clampVal(geom.minSpan * 0.085, 7.5, 11.2);
    const family = theme.id === 'modern-atlas' ? theme.typography.sansFamily : CLASSICAL_SERIF_FONT;
    ctx.font = `600 ${fontSize}px ${family}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.strokeStyle = style.labelHalo;
    ctx.lineWidth = Math.max(2.2, fontSize * 0.32);
    ctx.globalAlpha = 0.88;
    ctx.strokeText(label, geom.centroid[0], geom.centroid[1]);
    ctx.fillStyle = style.labelFill;
    ctx.fillText(label, geom.centroid[0], geom.centroid[1]);
    ctx.globalAlpha = 1;
  }

  ctx.restore();
}

/** Pass 1 & 2: Agricultural farm parcels, gate suburbs, and functional urban district blocks. */
export function renderCityFarmsAndBlocksPass(pass: StreetCanvasPassContext): void {
  const {
    ctx,
    layout,
    theme,
    options,
    palette,
    scaleComp,
    viewportScale,
    unitScale,
    suburbZones,
    hasExplicitTrees,
    p11,
    lod,
    preparedBlocks,
    landmarks,
  } = pass;
  // 1. Organic watercolor patchwork agricultural farm parcels (`kind === 'farm'`) with hand-inked furrows, hedgerows & orchards
  const farmBlocks = preparedBlocks.farmBlocks;
  if (farmBlocks.length > 0) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const farmAmp = clampVal(0.45 * unitScale, 0.18, 0.55);
    for (let i = 0; i < farmBlocks.length; i += 1) {
      const blk = farmBlocks[i];
      if (blk.polygon.length < 3) continue;
      if (options.clipBounds && !isPolyNearClip(blk.polygon, options.clipBounds, 28)) continue;
      const fill =
        palette.farmFills[deterministicHash(blk.id) % palette.farmFills.length];
      const farmRing = jitterClosedRing(blk.polygon, `farm_${blk.id}`, farmAmp, 22);

      // Feathered watercolor bleed beyond the hedge line: fields melt softly into the paper
      // instead of reading as stark floating green islands.
      ctx.beginPath();
      tracePoly(ctx, farmRing);
      ctx.strokeStyle = fill;
      ctx.globalAlpha = 0.1;
      ctx.lineWidth = Math.max(6, 18 * unitScale);
      ctx.stroke();
      ctx.globalAlpha = 0.16;
      ctx.lineWidth = Math.max(3, 9 * unitScale);
      ctx.stroke();
      ctx.globalAlpha = 1;

      ctx.beginPath();
      tracePoly(ctx, farmRing);
      ctx.fillStyle = fill;
      ctx.fill();

      // Pooled pigment along the inner edge (clipped to the parcel)
      ctx.save();
      ctx.beginPath();
      tracePoly(ctx, farmRing);
      ctx.clip('nonzero');
      ctx.strokeStyle = palette.treeCanopyDark;
      ctx.globalAlpha = 0.09;
      ctx.lineWidth = Math.max(5, 15 * unitScale);
      ctx.beginPath();
      tracePoly(ctx, farmRing);
      ctx.stroke();
      ctx.globalAlpha = 0.11;
      ctx.lineWidth = Math.max(2.4, 6 * unitScale);
      ctx.stroke();
      ctx.restore();

      const furrows = computeFarmFurrows(blk.polygon, Math.max(5.0, 7.2 * Math.max(0.7, unitScale)));
      if (furrows.length > 0) {
        ctx.strokeStyle = palette.farmFurrow;
        ctx.lineWidth = Math.max(0.28, 0.48 * Math.min(unitScale, scaleComp));
        ctx.beginPath();
        for (let f = 0; f < furrows.length; f += 1) {
          const [p0, p1] = furrows[f];
          const ctrl = computeFarmFurrowControl(p0, p1, i, f, unitScale);
          ctx.moveTo(p0[0], p0[1]);
          ctx.quadraticCurveTo(ctrl[0], ctrl[1], p1[0], p1[1]);
        }
        ctx.stroke();
      }

      // Occasional thatched farmsteads (warm straw-ochre cottage + companion timber barn strictly inside parcel)
      const farmsteads = computeFarmsteadBuildings(blk.polygon, blk.id, unitScale);
      if (farmsteads.length > 0) {
        const fsShX = 1.4 * unitScale;
        const fsShY = 1.7 * unitScale;
        const thatchLit = theme.isDark ? '#706046' : '#c9ad78';
        const thatchShade = theme.isDark ? '#544734' : '#a88c5c';
        const barnLit = theme.isDark ? '#5e4f3c' : '#b28e64';
        const barnShade = theme.isDark ? '#463a2c' : '#94734d';
        for (let fi = 0; fi < farmsteads.length; fi += 1) {
          const fs = farmsteads[fi];
          const facets = computePitchedRoofFacets(fs.polygon, fs.ridgeAngle);
          ctx.beginPath();
          tracePolyOffset(ctx, fs.polygon, fsShX, fsShY);
          ctx.fillStyle = palette.buildingShadow;
          ctx.fill('nonzero');

          ctx.beginPath();
          tracePoly(ctx, fs.polygon);
          ctx.fillStyle = fs.isMainHouse ? thatchLit : barnLit;
          ctx.fill('nonzero');

          if (facets.shadedPoly && facets.shadedPoly.length >= 3) {
            ctx.beginPath();
            tracePoly(ctx, facets.shadedPoly);
            ctx.fillStyle = fs.isMainHouse ? thatchShade : barnShade;
            ctx.fill('nonzero');
          }
          if (facets.ridge) {
            ctx.strokeStyle = theme.isDark ? 'rgba(220,200,156,0.45)' : 'rgba(250,240,214,0.65)';
            ctx.lineWidth = Math.max(0.24, 0.55 * Math.min(unitScale, scaleComp));
            ctx.beginPath();
            ctx.moveTo(facets.ridge[0][0], facets.ridge[0][1]);
            ctx.lineTo(facets.ridge[1][0], facets.ridge[1][1]);
            ctx.stroke();
          }
          ctx.beginPath();
          tracePoly(ctx, fs.polygon);
          ctx.strokeStyle = palette.buildingStroke;
          ctx.lineWidth = Math.max(0.25, 0.62 * Math.min(unitScale, scaleComp));
          ctx.stroke();
        }
      }

      // Hand-drawn multi-lobe scalloped woodland copses inside outer fields (ZERO single-circle green peas!)
      const orchardTrees = computeFarmOrchardTrees(blk.polygon, blk.id, unitScale);
      if (orchardTrees.length > 0) {
        const canopies = orchardTrees.map((ot, oi) => ({
          ot,
          poly: computeTreeCanopySilhouette(ot.pos[0], ot.pos[1], ot.r * 1.08, `${blk.id}_ot_${oi}`),
        }));
        ctx.fillStyle = palette.treeShadow;
        ctx.beginPath();
        for (let oi = 0; oi < canopies.length; oi += 1) {
          const { ot, poly } = canopies[oi];
          tracePolyOffset(ctx, poly, ot.r * 0.34, ot.r * 0.38);
        }
        ctx.fill('nonzero');

        // Fused outer moss ink contour (drawn BEFORE fill so overlapping canopies merge seamlessly!)
        ctx.strokeStyle = palette.treeStroke;
        ctx.globalAlpha = 0.42;
        ctx.lineWidth = Math.max(0.45, 0.95 * Math.min(unitScale, scaleComp));
        ctx.beginPath();
        for (let oi = 0; oi < canopies.length; oi += 1) {
          tracePoly(ctx, canopies[oi].poly);
        }
        ctx.stroke();
        ctx.globalAlpha = 1;

        ctx.fillStyle = palette.treeCanopyMid;
        ctx.beginPath();
        for (let oi = 0; oi < canopies.length; oi += 1) {
          tracePoly(ctx, canopies[oi].poly);
        }
        ctx.fill('nonzero');

        ctx.fillStyle = palette.treeCanopyLight;
        ctx.beginPath();
        for (let oi = 0; oi < canopies.length; oi += 1) {
          const { ot } = canopies[oi];
          const hlPoly = computeTreeCanopySilhouette(ot.pos[0] - ot.r * 0.22, ot.pos[1] - ot.r * 0.22, ot.r * 0.56, `${blk.id}_ohl_${oi}`);
          tracePoly(ctx, hlPoly);
        }
        ctx.fill('nonzero');
      }

      // Organic scalloped multi-lobe shrubby hedgerows hugging farm boundaries
      const hedges = computeFarmHedgerowDots(blk.polygon, blk.id, unitScale);
      if (hedges.length > 0) {
        ctx.fillStyle = palette.treeCanopyDark;
        ctx.globalAlpha = 0.46;
        ctx.beginPath();
        for (let hi = 0; hi < hedges.length; hi += 1) {
          const hd = hedges[hi];
          tracePoly(ctx, computeTreeCanopySilhouette(hd.pos[0], hd.pos[1], hd.r * 1.12, `${blk.id}_hd_${hi}`));
        }
        ctx.fill('nonzero');
        ctx.globalAlpha = 1;
      }

      ctx.beginPath();
      tracePoly(ctx, farmRing);
      // Soft hand-inked hedgerow band under the fine ink border
      ctx.strokeStyle = palette.treeCanopyDark;
      ctx.globalAlpha = 0.28;
      ctx.lineWidth = Math.max(1.0, 1.8 * unitScale);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = palette.farmBorder;
      ctx.lineWidth = Math.max(0.45, 0.78 * Math.min(unitScale, scaleComp));
      ctx.stroke();
    }
    ctx.restore();
  }

  // 1b. Gate suburbs (`suburbZones`) ground pads outside the outer wall (drawn before moats & walls!)
  if (suburbZones.length > 0) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (let i = 0; i < suburbZones.length; i += 1) {
      const sub = suburbZones[i];
      if (sub.polygon.length < 3) continue;
      if (options.clipBounds && !isPolyNearClip(sub.polygon, options.clipBounds, 24)) continue;
      ctx.beginPath();
      tracePoly(ctx, sub.polygon);
      ctx.fillStyle = palette.suburbFill;
      ctx.fill();
      ctx.strokeStyle = palette.suburbStroke;
      ctx.lineWidth = Math.max(0.65, 0.85 * scaleComp);
      ctx.stroke();
    }
    ctx.restore();
  }

  // 2. Functional urban district blocks (`blocks` excluding `'farm'`) — drawn BEFORE moats & waterFeatures
  //    so through-rivers, moats, and split river-island canals flow continuously without opaque block clipping.
  const { urbanBlocks, urbanBBoxes } = preparedBlocks;
  if (urbanBlocks.length > 0) {
    const blockStrokeW = lod.isMacroOverview
      ? Math.max(0.18, 0.42 * Math.min(unitScale, scaleComp))
      : clampVal(0.65 / viewportScale, 0.05, 0.52);
    const blkClip = options.clipBounds;
    const bMinX = blkClip ? blkClip[0] - 24 : -Infinity;
    const bMinY = blkClip ? blkClip[1] - 24 : -Infinity;
    const bMaxX = blkClip ? blkClip[2] + 24 : Infinity;
    const bMaxY = blkClip ? blkClip[3] + 24 : Infinity;

    const visibleBlocks: StreetBlockZone[] = [];
    const fillBuckets = new Map<string, StreetBlockZone[]>();
    const softVillageYardBuckets = new Map<string, StreetBlockZone[]>();
    const plinthBlocks: StreetBlockZone[] = [];
    const strokeBlocks: StreetBlockZone[] = [];
    const isTracingBlock = theme.id === 'tracing-overlay';

    for (let i = 0; i < urbanBlocks.length; i += 1) {
      if (blkClip) {
        const base = i * 4;
        if (
          urbanBBoxes[base + 2] < bMinX ||
          urbanBBoxes[base] > bMaxX ||
          urbanBBoxes[base + 3] < bMinY ||
          urbanBBoxes[base + 1] > bMaxY
        ) {
          continue;
        }
      }
      const blk = urbanBlocks[i];
      if (isCitadelPlinthBlock(blk)) {
        plinthBlocks.push(blk);
        continue;
      }
      visibleBlocks.push(blk);
      if (isSoftVillageYardBlock(blk, layout)) {
        const softFill = blendHexColors(resolveZoneBlockFill(blk, palette, theme), palette.ground, 0.72);
        let grp = softVillageYardBuckets.get(softFill);
        if (!grp) {
          grp = [];
          softVillageYardBuckets.set(softFill, grp);
        }
        grp.push(blk);
        continue;
      }
      const fillCol = resolveZoneBlockFill(blk, palette, theme);
      let grp = fillBuckets.get(fillCol);
      if (!grp) {
        grp = [];
        fillBuckets.set(fillCol, grp);
      }
      grp.push(blk);
      if (!lod.isMacroOverview || isTracingBlock || blk.kind === 'plaza' || blk.kind === 'park') {
        strokeBlocks.push(blk);
      }
    }

    if (visibleBlocks.length > 0 || plinthBlocks.length > 0) {
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';

      // Batched chunked block ground washes (eliminates 1,800 separate fill calls per frame!)
      for (const [fillCol, grp] of fillBuckets.entries()) {
        ctx.fillStyle = fillCol;
        ctx.beginPath();
        let fc = 0;
        for (let k = 0; k < grp.length; k += 1) {
          tracePoly(ctx, grp[k].polygon);
          fc += 1;
          if (fc >= CANVAS_PATH_CHUNK) {
            ctx.fill('nonzero');
            ctx.beginPath();
            fc = 0;
          }
        }
        if (fc > 0) ctx.fill('nonzero');
      }

      // Ultra-soft translucent village hamlet yards (blended seamlessly into clearing earth, zero box borders)
      if (softVillageYardBuckets.size > 0) {
        ctx.globalAlpha = 0.3;
        for (const [softCol, grp] of softVillageYardBuckets.entries()) {
          ctx.fillStyle = softCol;
          ctx.beginPath();
          let sc = 0;
          for (let k = 0; k < grp.length; k += 1) {
            tracePoly(ctx, grp[k].polygon);
            sc += 1;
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

      if (strokeBlocks.length > 0) {
        ctx.strokeStyle = palette.blockStroke;
        ctx.lineWidth = blockStrokeW;
        ctx.beginPath();
        let sc = 0;
        for (let k = 0; k < strokeBlocks.length; k += 1) {
          tracePoly(ctx, strokeBlocks[k].polygon);
          sc += 1;
          if (sc >= CANVAS_PATH_CHUNK) {
            ctx.stroke();
            ctx.beginPath();
            sc = 0;
          }
        }
        if (sc > 0) ctx.stroke();
      }

      for (let i = 0; i < plinthBlocks.length; i += 1) {
        drawCitadelPlinthBlockCanvas(ctx, plinthBlocks[i], palette, theme, unitScale, scaleComp);
      }

      for (let i = 0; i < visibleBlocks.length; i += 1) {
        const blk = visibleBlocks[i];
        if (blk.kind === 'park' && !hasExplicitTrees) {
          const dots = computeParkTreeDots(blk.polygon, blk.id);
          const dotR = Math.max(1.8, 4.2 * unitScale);
          ctx.fillStyle = palette.treeShadow;
          ctx.beginPath();
          for (let d = 0; d < dots.length; d += 1) {
            const [tx, ty] = dots[d];
            tracePolyOffset(ctx, computeTreeCanopySilhouette(tx, ty, dotR, `${blk.id}_pk_${d}`), dotR * 0.3, dotR * 0.34);
          }
          ctx.fill('nonzero');
          ctx.fillStyle = palette.parkTreeFill;
          ctx.beginPath();
          for (let d = 0; d < dots.length; d += 1) {
            const [tx, ty] = dots[d];
            tracePoly(ctx, computeTreeCanopySilhouette(tx, ty, dotR, `${blk.id}_pk_${d}`));
          }
          ctx.fill('nonzero');
        }

        // Open interior courtyard / garden center carved out by perimeter-block layout
        if (blk.courtyard && blk.courtyard.length >= 3) {
          const isGarden = Boolean(blk.hasCourtyardGarden) || blk.zoneArchetype === 'noble_wealthy';
          ctx.beginPath();
          tracePoly(ctx, blk.courtyard);
          ctx.fillStyle = isGarden ? p11.gardenFill : p11.stoneFill;
          ctx.fill('nonzero');
          if (!lod.isMacroOverview || isGarden) {
            ctx.strokeStyle = isGarden ? p11.gardenStroke : p11.stoneStroke;
            ctx.lineWidth = lod.isStreetLevel
              ? clampVal(0.75 / viewportScale, 0.05, 0.45)
              : Math.max(0.22, 0.65 * Math.min(unitScale, scaleComp));
            ctx.stroke();
          }

          // Crisp courtyard stone kerb inner hairline at LOD 3 street-level stroll
          if (lod.isStreetLevel && blk.courtyard.length >= 3) {
            const [ccx, ccy] = computePolygonCentroid(blk.courtyard);
            ctx.beginPath();
            for (let ci = 0; ci < blk.courtyard.length; ci += 1) {
              const px = ccx + (blk.courtyard[ci][0] - ccx) * 0.88;
              const py = ccy + (blk.courtyard[ci][1] - ccy) * 0.88;
              if (ci === 0) ctx.moveTo(px, py);
              else ctx.lineTo(px, py);
            }
            ctx.closePath();
            ctx.strokeStyle = isGarden ? p11.gardenStroke : p11.stoneStroke;
            ctx.globalAlpha = 0.55;
            ctx.lineWidth = clampVal(0.45 / viewportScale, 0.03, 0.25);
            ctx.stroke();
            ctx.globalAlpha = 1;
          }

          if (isGarden) {
            const [gcx, gcy] = computePolygonCentroid(blk.courtyard);
            const [gMinX, gMinY, gMaxX, gMaxY] = computePolygonBounds(blk.courtyard);
            const gW = gMaxX - gMinX;
            const gH = gMaxY - gMinY;
            if (gW >= 12 * unitScale && gH >= 12 * unitScale) {
              ctx.strokeStyle = p11.gardenPath;
              ctx.lineWidth = Math.max(0.38, 1.15 * Math.min(unitScale, scaleComp));
              ctx.beginPath();
              ctx.moveTo(gcx - gW * 0.28, gcy);
              ctx.lineTo(gcx + gW * 0.28, gcy);
              ctx.moveTo(gcx, gcy - gH * 0.28);
              ctx.lineTo(gcx, gcy + gH * 0.28);
              ctx.stroke();

              // Organic scalloped multi-lobe garden shrub cluster (ZERO green-pea circles!)
              const gh = deterministicHash(blk.id);
              const shrubCount = 2 + (gh % 3);
              const baseSr = Math.max(1.1, Math.min(3.4, Math.min(gW, gH) * 0.11));
              ctx.fillStyle = p11.shrubFill;
              ctx.beginPath();
              for (let si = 0; si < shrubCount; si += 1) {
                const ang = ((gh % 360) * Math.PI) / 180 + si * 2.15 + ((gh >> (si * 3)) & 7) * 0.14;
                const dist = Math.min(gW, gH) * (0.14 + (((gh >> (si * 4 + 2)) & 7) / 7) * 0.12);
                const sr = baseSr * (0.78 + (((gh >> (si * 2 + 5)) & 3) / 3) * 0.45);
                const sx = gcx + Math.cos(ang) * dist;
                const sy = gcy + Math.sin(ang) * dist;
                tracePoly(ctx, computeTreeCanopySilhouette(sx, sy, sr * 1.08, `${blk.id}_sh_${si}`));
              }
              ctx.fill('nonzero');

              // Ultra-micro (>= 550%–600%+) courtyard detail: sunlit shrub highlights, stepping pavers & parterre ring
              if (lod.isUltraMicro) {
                const umAlpha = lod.ultraMicroAlpha;
                ctx.save();
                ctx.globalAlpha = 0.72 * umAlpha;
                ctx.fillStyle = palette.treeCanopyLight;
                ctx.beginPath();
                for (let si = 0; si < shrubCount; si += 1) {
                  const ang = ((gh % 360) * Math.PI) / 180 + si * 2.15 + ((gh >> (si * 3)) & 7) * 0.14;
                  const sDist = Math.min(gW, gH) * (0.14 + (((gh >> (si * 4 + 2)) & 7) / 7) * 0.12);
                  const sr = baseSr * (0.78 + (((gh >> (si * 2 + 5)) & 3) / 3) * 0.45);
                  const hx = gcx + Math.cos(ang) * sDist - sr * 0.28;
                  const hy = gcy + Math.sin(ang) * sDist - sr * 0.28;
                  if (!pointInRing([hx, hy], blk.courtyard)) continue;
                  const hr = Math.max(0.28, sr * 0.46);
                  ctx.moveTo(hx + hr, hy);
                  ctx.arc(hx, hy, hr, 0, Math.PI * 2);
                }
                ctx.fill('nonzero');

                // Clamped stepping-stone pavers along garden paths
                ctx.strokeStyle = p11.gardenStroke;
                ctx.globalAlpha = 0.48 * umAlpha;
                ctx.lineWidth = clampVal(0.45 / viewportScale, 0.025, 0.16);
                ctx.beginPath();
                for (let stp = -2; stp <= 2; stp += 1) {
                  if (stp === 0) continue;
                  const px = gcx + stp * gW * 0.11;
                  const py = gcy + stp * gH * 0.11;
                  const tick = Math.max(0.22, Math.min(gW, gH) * 0.045);
                  if (pointInRing([px, gcy - tick], blk.courtyard) && pointInRing([px, gcy + tick], blk.courtyard)) {
                    ctx.moveTo(px, gcy - tick);
                    ctx.lineTo(px, gcy + tick);
                  }
                  if (pointInRing([gcx - tick, py], blk.courtyard) && pointInRing([gcx + tick, py], blk.courtyard)) {
                    ctx.moveTo(gcx - tick, py);
                    ctx.lineTo(gcx + tick, py);
                  }
                }
                ctx.stroke();
                ctx.restore();
              }
            }
          } else if (lod.isUltraMicro) {
            // Ultra-micro (>= 550%–600%+) stone courtyard flagstone joints & wellhead cistern strictly clamped inside courtyard
            const [scx, scy] = computePolygonCentroid(blk.courtyard);
            const [sMinX, sMinY, sMaxX, sMaxY] = computePolygonBounds(blk.courtyard);
            const sW = sMaxX - sMinX;
            const sH = sMaxY - sMinY;
            if (sW >= 4.0 && sH >= 4.0 && pointInRing([scx, scy], blk.courtyard)) {
              const umAlpha = lod.ultraMicroAlpha;
              ctx.save();
              ctx.strokeStyle = p11.stoneStroke;
              ctx.globalAlpha = 0.52 * umAlpha;
              ctx.lineWidth = clampVal(0.42 / viewportScale, 0.022, 0.16);
              const wellR = Math.max(0.26, Math.min(1.05, Math.min(sW, sH) * 0.09));
              if (
                pointInRing([scx + wellR, scy], blk.courtyard) &&
                pointInRing([scx - wellR, scy], blk.courtyard) &&
                pointInRing([scx, scy + wellR], blk.courtyard) &&
                pointInRing([scx, scy - wellR], blk.courtyard)
              ) {
                ctx.beginPath();
                ctx.arc(scx, scy, wellR, 0, Math.PI * 2);
                ctx.stroke();
              }
              const hSpan = sW * 0.24;
              const vSpan = sH * 0.24;
              ctx.beginPath();
              if (
                pointInRing([scx - hSpan, scy], blk.courtyard) &&
                pointInRing([scx + hSpan, scy], blk.courtyard)
              ) {
                ctx.moveTo(scx - hSpan, scy);
                ctx.lineTo(scx + hSpan, scy);
              }
              if (
                pointInRing([scx, scy - vSpan], blk.courtyard) &&
                pointInRing([scx, scy + vSpan], blk.courtyard)
              ) {
                ctx.moveTo(scx, scy - vSpan);
                ctx.lineTo(scx, scy + vSpan);
              }
              ctx.stroke();
              ctx.restore();
            }
          }
        }
      }
      ctx.restore();
    }
  }

  // 2b. Ground stone precinct terrace aprons around EVERY landmark (drawn strictly BENEATH water, streets, walls & roofs!)
  // Eliminates bare beige paper halos around landmarks without ever overlapping adjacent roads or neighboring eaves.
  if (landmarks.length > 0) {
    const lmStrokeScale =
      viewportScale >= 1.5
        ? clampVal(1 / Math.pow(viewportScale, 0.58), 0.2, 1)
        : Math.min(1, Math.max(0.58, unitScale) * scaleComp);
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (let li = 0; li < landmarks.length; li += 1) {
      const lm = landmarks[li];
      const precinct = buildLandmarkPrecinctDetails(lm, unitScale);
      if (!precinct || precinct.terracePoly.length < 3) continue;
      if (options.clipBounds && !isPolyNearClip(precinct.terracePoly, options.clipBounds, 18)) continue;
      const colors = resolveLandmarkColors(lm, palette, theme);
      const wallCol =
        lm.size === 'monumental' || lm.category === 'palace' || lm.category === 'black_market'
          ? colors.accent
          : palette.landmarkCourtyardStroke;

      // Warm limestone terrace fill
      ctx.beginPath();
      tracePoly(ctx, precinct.terracePoly);
      ctx.fillStyle = colors.courtyard;
      ctx.fill('nonzero');

      // Delicate ashlar / radial stone terrace paving lines
      if (precinct.terracePavingLines.length > 0) {
        ctx.strokeStyle = palette.landmarkCourtyardStroke;
        ctx.globalAlpha = 0.28;
        ctx.lineWidth = Math.max(0.18, 0.48 * lmStrokeScale);
        ctx.beginPath();
        for (let pi = 0; pi < precinct.terracePavingLines.length; pi += 1) {
          const seg = precinct.terracePavingLines[pi];
          ctx.moveTo(seg[0][0], seg[0][1]);
          ctx.lineTo(seg[1][0], seg[1][1]);
        }
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      // Low stone precinct terrace curb / enclosure wall with open front gateway
      if (precinct.terraceWallSegments.length > 0) {
        if (lm.category === 'black_market') {
          ctx.setLineDash([4 * lmStrokeScale, 3 * lmStrokeScale]);
        }
        ctx.strokeStyle = wallCol;
        ctx.globalAlpha = 0.72;
        ctx.lineWidth = Math.max(0.28, (lm.size === 'monumental' ? 1.55 : 1.1) * lmStrokeScale);
        ctx.beginPath();
        for (let wi = 0; wi < precinct.terraceWallSegments.length; wi += 1) {
          const seg = precinct.terraceWallSegments[wi];
          if (seg.length < 2) continue;
          ctx.moveTo(seg[0][0], seg[0][1]);
          for (let k = 1; k < seg.length; k += 1) ctx.lineTo(seg[k][0], seg[k][1]);
        }
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
      }

      // Twin square stone gate piers flanking the terrace gateway
      if (precinct.terraceGatePiers.length > 0) {
        ctx.fillStyle = palette.towerFill;
        ctx.strokeStyle = wallCol;
        ctx.lineWidth = Math.max(0.22, 0.68 * lmStrokeScale);
        for (let gi = 0; gi < precinct.terraceGatePiers.length; gi += 1) {
          ctx.beginPath();
          tracePoly(ctx, precinct.terraceGatePiers[gi]);
          ctx.fill('nonzero');
          ctx.stroke();
        }
      }
    }
    ctx.restore();
  }

}
