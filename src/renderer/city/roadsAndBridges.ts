/**
 * World Map Studio — City Street Layout — Canvas Pass 4 & 5 (4-Tier Capillary Streets, Rails, Bridges & Monumental Spans)
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  StreetSegment,
  StreetWallRing,
  StreetWaterFeature,
  ThemeTokens,
  Vec2,
} from '../../schema';
import { offsetPolyline, sampleRouteAlongArc, smoothRoutePolyline } from '../drawRoutes';
import {
  getPreparedStreetNetwork,
  type PreparedCasedStreetTier,
  type StreetCanvasPassContext,
} from './caches';
import {
  computeBridgeDimensions,
  computeMonumentalBridgeGeometry,
  isElevatedMonumentalStreet,
} from './geometry/featureGeometry';
import { CLASSICAL_SERIF_FONT } from './geometry/lod';
import {
  CANVAS_PATH_CHUNK,
  type StreetLayoutPalette,
  type WallCourtyardThemeColors,
} from './palette';
import { computePolygonCentroid, normalizeUprightAngleRad, traceLine } from './sharedGeometry';
import { computeMoatCausewaySpan } from './wallsAndGates';

function drawStreetRailCanvas(
  ctx: CanvasRenderingContext2D,
  seg: StreetSegment,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  scaleComp: number,
  unitScale = 1,
): void {
  if (seg.points.length < 2) return;
  const smoothed = smoothRoutePolyline(seg.points, 4);
  const gauge = Math.max(1.4, Math.min(7.5, seg.width * 0.72));
  const railW = Math.max(0.32, Math.min(1.15, 1.05 * unitScale) * scaleComp);

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Ballast bed
  ctx.strokeStyle = palette.railBallast;
  ctx.globalAlpha = 0.85;
  ctx.lineWidth = gauge + Math.max(1.2, 4.0 * unitScale);
  ctx.beginPath();
  traceLine(ctx, smoothed);
  ctx.stroke();

  // Ties / sleepers
  ctx.globalAlpha = 0.92;
  if (theme.id === 'modern-atlas' && !palette.isUnderworld) {
    ctx.strokeStyle = palette.railColor;
    ctx.lineWidth = Math.max(1.1, gauge * 0.65);
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();

    ctx.strokeStyle = palette.railTieColor;
    ctx.lineWidth = Math.max(0.55, gauge * 0.36);
    ctx.setLineDash([Math.max(2.2, 6 * unitScale), Math.max(2.2, 6 * unitScale)]);
    ctx.lineCap = 'butt';
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();
    ctx.setLineDash([]);
  } else {
    const tieSpacing = Math.max(2.4, gauge * 2.0);
    const tieHalf = gauge * 0.9;
    const ties = sampleRouteAlongArc(smoothed, tieSpacing, tieSpacing * 0.5);
    ctx.strokeStyle = palette.railTieColor;
    ctx.lineWidth = Math.max(0.28, railW * 0.92);
    ctx.beginPath();
    for (let i = 0; i < ties.length; i += 1) {
      const t = ties[i];
      ctx.moveTo(
        t.point[0] - t.normal[0] * tieHalf,
        t.point[1] - t.normal[1] * tieHalf,
      );
      ctx.lineTo(
        t.point[0] + t.normal[0] * tieHalf,
        t.point[1] + t.normal[1] * tieHalf,
      );
    }
    ctx.stroke();

    const leftRail = offsetPolyline(smoothed, gauge * 0.46);
    const rightRail = offsetPolyline(smoothed, -gauge * 0.46);
    ctx.strokeStyle = palette.railColor;
    ctx.lineWidth = railW;
    ctx.beginPath();
    traceLine(ctx, leftRail);
    ctx.stroke();
    ctx.beginPath();
    traceLine(ctx, rightRail);
    ctx.stroke();
  }

  ctx.restore();
}

function drawBridgeCanvas(
  ctx: CanvasRenderingContext2D,
  bridge: NonNullable<StreetWaterFeature['bridges']>[number],
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale = 1,
): void {
  const [x, y] = bridge.position;
  const dims = computeBridgeDimensions(bridge, unitScale);
  const { halfLen, halfW, wingOut, wingDrop } = dims;
  const shX = Math.max(0.55, Math.min(2.0 * unitScale, halfW * 0.48));
  const shY = Math.max(0.65, Math.min(2.3 * unitScale, halfW * 0.56));
  const parapetW = Math.max(0.32, Math.min(halfW * 0.34, 1.35 * Math.min(unitScale, scaleComp)));

  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(bridge.angle);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Subtle drop shadow cast onto water strictly beneath the slim bridge span
  ctx.fillStyle = palette.bridgeShadow;
  ctx.fillRect(-halfLen + shX, -halfW + shY, halfLen * 2, halfW * 2);

  // Crisp narrow stone bridge deck flaring cleanly into splayed wing-wall abutments
  // so bank road approaches meet the masonry deck with zero visible gap or seam
  ctx.fillStyle = palette.bridgeDeck;
  ctx.beginPath();
  ctx.moveTo(-halfLen - wingOut, -halfW - wingDrop);
  ctx.lineTo(-halfLen, -halfW);
  ctx.lineTo(halfLen, -halfW);
  ctx.lineTo(halfLen + wingOut, -halfW - wingDrop);
  ctx.lineTo(halfLen + wingOut, halfW + wingDrop);
  ctx.lineTo(halfLen, halfW);
  ctx.lineTo(-halfLen, halfW);
  ctx.lineTo(-halfLen - wingOut, halfW + wingDrop);
  ctx.closePath();
  ctx.fill('nonzero');

  // Subtle central stone arch rib line hinting at vaulted masonry span
  ctx.strokeStyle = palette.bridgeParapet;
  ctx.globalAlpha = 0.24;
  ctx.lineWidth = Math.max(0.24, parapetW * 0.65);
  ctx.beginPath();
  ctx.moveTo(0, -halfW);
  ctx.lineTo(0, halfW);
  ctx.stroke();
  ctx.globalAlpha = 1;

  // Thin stone parapets with delicate splayed wing-wall abutments
  ctx.strokeStyle = palette.bridgeParapet;
  ctx.lineWidth = parapetW;
  ctx.beginPath();
  ctx.moveTo(-halfLen - wingOut, -halfW - wingDrop);
  ctx.lineTo(-halfLen, -halfW);
  ctx.lineTo(halfLen, -halfW);
  ctx.lineTo(halfLen + wingOut, -halfW - wingDrop);
  ctx.moveTo(-halfLen - wingOut, halfW + wingDrop);
  ctx.lineTo(-halfLen, halfW);
  ctx.lineTo(halfLen, halfW);
  ctx.lineTo(halfLen + wingOut, halfW + wingDrop);
  ctx.stroke();

  ctx.restore();
}

function drawMoatGateCausewayCanvas(
  ctx: CanvasRenderingContext2D,
  wall: StreetWallRing,
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale = 1,
): void {
  if (!wall.hasMoat || !wall.gates || wall.gates.length === 0) return;
  const [wcx, wcy] = computePolygonCentroid(wall.outerRing);
  const thickness = Math.max(1.8 * unitScale + 1.1, wall.thickness || 7);

  ctx.save();
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'round';

  for (let i = 0; i < wall.gates.length; i += 1) {
    const gate = wall.gates[i];
    const [gx, gy] = gate.position;
    const span = computeMoatCausewaySpan(
      wall,
      gate,
      wcx,
      wcy,
      thickness,
      unitScale,
    );
    if (!span) continue;
    const { startX, endX, spanLen, halfW } = span;
    const shX = 1.6 * unitScale;
    const shY = 2.0 * unitScale;

    ctx.save();
    ctx.translate(gx, gy);
    ctx.rotate(gate.angle);

    ctx.fillStyle = palette.bridgeShadow;
    ctx.fillRect(startX + shX, -halfW + shY, spanLen, halfW * 2);

    ctx.fillStyle = palette.bridgeDeck;
    ctx.fillRect(startX, -halfW, spanLen, halfW * 2);

    ctx.strokeStyle = palette.bridgeParapet;
    ctx.lineWidth = Math.max(0.38, 1.4 * Math.min(unitScale, scaleComp));
    ctx.beginPath();
    ctx.moveTo(startX, -halfW);
    ctx.lineTo(endX, -halfW);
    ctx.moveTo(startX, halfW);
    ctx.lineTo(endX, halfW);
    ctx.stroke();

    ctx.restore();
  }

  ctx.restore();
}

/**
 * Renders elevated monumental bridges, viaducts, and grand avenues in a dedicated
 * top-of-geometry pass on Canvas 2D: soft drop shadow onto river/roofs, wide pale
 * marble/platinum stone deck, stone balustrades + rhythmic piers, symmetric
 * semicircular mid-span overlook balconies, and bold tangent-aligned deck title.
 */
export function drawMonumentalStreetsCanvas(
  ctx: CanvasRenderingContext2D,
  streets: readonly StreetSegment[],
  p11: WallCourtyardThemeColors,
  theme: ThemeTokens,
  scaleComp: number,
  unitScale = 1,
): void {
  const monumental = streets.filter(
    (s) => isElevatedMonumentalStreet(s) && s.points.length >= 2,
  );
  if (monumental.length === 0) return;

  const streetFamily =
    theme.id === 'modern-atlas'
      ? theme.typography.sansFamily
      : CLASSICAL_SERIF_FONT;

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'butt';

  for (let i = 0; i < monumental.length; i += 1) {
    const seg = monumental[i];
    const smoothed = smoothRoutePolyline(seg.points, 5);
    if (smoothed.length < 2) continue;

    const isElevated =
      Boolean(seg.elevated) || seg.style === 'monumental_bridge' || seg.style === 'viaduct';
    const deckW = Math.max(isElevated ? 6.5 : 5.5, seg.width);
    const geom = computeMonumentalBridgeGeometry(smoothed, deckW, unitScale);
    const parapetOff = geom.halfWidth + Math.max(0.55, 0.95 * unitScale);
    const shX = isElevated ? Math.max(2.6, 5.2 * unitScale) : Math.max(1.2, 2.2 * unitScale);
    const shY = isElevated ? Math.max(3.2, 6.4 * unitScale) : Math.max(1.5, 2.8 * unitScale);
    const leftEdge = offsetPolyline(smoothed, parapetOff);
    const rightEdge = offsetPolyline(smoothed, -parapetOff);

    // 1. Soft elevated drop shadow cast onto underlying river / streets / roofs
    ctx.save();
    ctx.strokeStyle = p11.monumentalShadow;
    ctx.fillStyle = p11.monumentalShadow;
    ctx.globalAlpha = isElevated ? 0.56 : 0.3;
    ctx.lineWidth = deckW + Math.max(1.6, 3.2 * unitScale);
    ctx.beginPath();
    traceLine(
      ctx,
      smoothed.map((p) => [p[0] + shX, p[1] + shY] as Vec2),
    );
    ctx.stroke();
    if (isElevated && geom.totalLength >= deckW * 2.2) {
      for (const side of [-1, 1] as const) {
        const ocx = geom.midpoint[0] + geom.normal[0] * geom.halfWidth * side + shX;
        const ocy = geom.midpoint[1] + geom.normal[1] * geom.halfWidth * side + shY;
        ctx.beginPath();
        ctx.arc(ocx, ocy, geom.overlookRadius, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();

    // 2. Outer parapet stone casing
    ctx.strokeStyle = p11.monumentalParapet;
    ctx.lineWidth = deckW + Math.max(1.4, 2.8 * unitScale);
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();

    // 3. Symmetric semicircular mid-span overlook balconies (filled beneath inner deck blend)
    if (isElevated && geom.totalLength >= deckW * 2.2) {
      for (const side of [-1, 1] as const) {
        const ocx = geom.midpoint[0] + geom.normal[0] * geom.halfWidth * side;
        const ocy = geom.midpoint[1] + geom.normal[1] * geom.halfWidth * side;
        ctx.fillStyle = p11.monumentalDeck;
        ctx.strokeStyle = p11.monumentalParapet;
        ctx.lineWidth = Math.max(0.75, 1.55 * unitScale);
        ctx.beginPath();
        ctx.arc(ocx, ocy, geom.overlookRadius, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        // Delicate stone balustrade inner trim ring on overlook balcony
        ctx.strokeStyle = p11.monumentalDeckSeam;
        ctx.lineWidth = Math.max(0.35, 0.72 * unitScale);
        ctx.beginPath();
        ctx.arc(ocx, ocy, Math.max(1.2, geom.overlookRadius * 0.72), 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // 4. Wide pale platinum / warm marble stone deck
    ctx.strokeStyle = p11.monumentalDeck;
    ctx.lineWidth = deckW;
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();

    // 5. Subtle center ceremonial stone seam / paving bands
    ctx.strokeStyle = p11.monumentalDeckSeam;
    ctx.lineWidth = Math.max(0.35, 0.8 * unitScale);
    ctx.setLineDash([Math.max(2.4, 6.2 * unitScale), Math.max(1.8, 4.4 * unitScale)]);
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();
    ctx.setLineDash([]);

    // 6. Crisp stone balustrades / parapets along both edges
    ctx.strokeStyle = p11.monumentalParapet;
    ctx.lineWidth = Math.max(0.55, 1.15 * unitScale);
    ctx.beginPath();
    traceLine(ctx, leftEdge);
    traceLine(ctx, rightEdge);
    ctx.stroke();

    // 7. Rhythmic bridge piers / stone balusters spaced cleanly along deck
    if (geom.piers.length > 0) {
      const pierR = Math.max(0.75, Math.min(2.8, deckW * 0.16));
      for (let pi = 0; pi < geom.piers.length; pi += 1) {
        const pier = geom.piers[pi];
        if (pier.isMidOverlook && isElevated) continue;
        for (const side of [-1, 1] as const) {
          const px = pier.point[0] + pier.normal[0] * parapetOff * side;
          const py = pier.point[1] + pier.normal[1] * parapetOff * side;
          ctx.fillStyle = p11.monumentalPier;
          ctx.strokeStyle = p11.monumentalParapet;
          ctx.lineWidth = Math.max(0.32, 0.72 * unitScale);
          ctx.beginPath();
          ctx.arc(px, py, pierR, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
    }

    // 8. End abutment stone plazas / pylons framing bridge approaches
    if (isElevated) {
      for (const endIdx of [0, smoothed.length - 1] as const) {
        const endPt = smoothed[endIdx];
        const nextPt = endIdx === 0 ? smoothed[1] : smoothed[smoothed.length - 2];
        const dx = endPt[0] - nextPt[0];
        const dy = endPt[1] - nextPt[1];
        const len = Math.max(1e-6, Math.hypot(dx, dy));
        const nx = -dy / len;
        const ny = dx / len;
        const pylonR = Math.max(1.1, Math.min(3.2, deckW * 0.2));
        for (const side of [-1, 1] as const) {
          const px = endPt[0] + nx * parapetOff * side;
          const py = endPt[1] + ny * parapetOff * side;
          ctx.fillStyle = p11.monumentalPier;
          ctx.strokeStyle = p11.monumentalParapet;
          ctx.lineWidth = Math.max(0.36, 0.85 * unitScale);
          ctx.fillRect(px - pylonR, py - pylonR, pylonR * 2, pylonR * 2);
          ctx.strokeRect(px - pylonR, py - pylonR, pylonR * 2, pylonR * 2);
        }
      }
    }

    // 9. Smooth tangent-aligned monumental street / bridge name along deck centerline
    const cleanName = (seg.name ?? '').trim();
    if (cleanName && geom.totalLength >= 24) {
      const angleRad = normalizeUprightAngleRad(geom.angleRad);
      const fontSize = Math.max(2.0, Math.min(13.5 * scaleComp, Math.max(9.8 * scaleComp, deckW * 0.72)));
      ctx.save();
      ctx.translate(geom.midpoint[0], geom.midpoint[1]);
      ctx.rotate(angleRad);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `700 ${fontSize}px ${streetFamily}`;
      ctx.strokeStyle = p11.monumentalLabelHalo;
      ctx.lineWidth = Math.max(0.9, 3.8 * scaleComp);
      ctx.strokeText(cleanName, 0, 0);
      ctx.fillStyle = p11.monumentalLabelFill;
      ctx.fillText(cleanName, 0, 0);
      ctx.restore();
    }
  }

  ctx.restore();
}

/** Pass 4 & 5: Flat ground-level 4-tier capillary streets, rails, bridges & stone moat gate causeways. */
export function renderCityStreetsAndBridgesPass(pass: StreetCanvasPassContext): void {
  const {
    ctx,
    layout,
    theme,
    options,
    palette,
    scaleComp,
    unitScale,
    isUnderworld,
    wallRings,
    p11,
    lod,
  } = pass;
  // 4. Flat ground-level 4-tier capillary street hierarchy (`dirt_path` -> `passage` -> `alley` -> `street` -> `arterial` -> `rail`)
  //    - LOD 1 (`< 1.25`): L4 `passage` strokes strictly suppressed so panoramas read clean & grand;
  //    - LOD 2 (`1.25–3.20`): L4 `passage` fades in smoothly (`lod.passageAlpha`) with delicate warm paving;
  //    - LOD 3 (`>= 3.20` to `24.0`): Full crisp L4 `passage` walkability alongside L1–L3 avenues & alleys.
  //    Only genuinely elevated spans (`monumental_bridge` / `viaduct`) render later above water & roofs!
  if (layout.streets.length > 0) {
    const preparedStreets = getPreparedStreetNetwork(layout, unitScale);
    const { dirtPaths, passages, alleys, streets, arterials, groundAvenues, rails } = preparedStreets;
    const stClip = options.clipBounds;
    const sMinX = stClip ? stClip[0] - 28 : -Infinity;
    const sMinY = stClip ? stClip[1] - 28 : -Infinity;
    const sMaxX = stClip ? stClip[2] + 28 : Infinity;
    const sMaxY = stClip ? stClip[3] + 28 : Infinity;

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (dirtPaths.length > 0) {
      for (let i = 0; i < dirtPaths.length; i += 1) {
        const seg = dirtPaths[i];
        const smoothed = smoothRoutePolyline(seg.points, 3);
        const baseW = Math.max(1.0, seg.width);
        ctx.strokeStyle = palette.dirtBed;
        ctx.lineWidth = baseW;
        ctx.beginPath();
        traceLine(ctx, smoothed);
        ctx.stroke();

        ctx.strokeStyle = palette.dirtVerge;
        ctx.lineWidth = Math.max(0.32, 1.1 * Math.min(unitScale, scaleComp));
        ctx.setLineDash([Math.max(1.8, 4.5 * unitScale), Math.max(1.8, 4.5 * unitScale)]);
        const left = offsetPolyline(smoothed, baseW * 0.48);
        const right = offsetPolyline(smoothed, -baseW * 0.48);
        ctx.beginPath();
        traceLine(ctx, left);
        ctx.stroke();
        ctx.beginPath();
        traceLine(ctx, right);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    const drawPreparedCasedTier = (
      tier: PreparedCasedStreetTier,
      casingColor: string,
      fillColor: string,
      casingDelta: number,
      isPrimaryCorridor: boolean,
      alpha = 1,
    ): void => {
      const count = tier.pts.length;
      if (count === 0 || alpha <= 0.005) return;

      // Group visible polylines by quantized width key so hundreds of alleys/passages batch
      // cleanly into 128-segment strokes with strictly `'butt'` caps (zero protruding blisters!)
      const byWidth = new Map<number, number[]>();
      const widthSum = new Map<number, number>();
      let visibleCount = 0;
      const { bboxes, widthKeys, widths, pts } = tier;
      for (let i = 0; i < count; i += 1) {
        if (stClip) {
          const base = i * 4;
          if (
            bboxes[base + 2] < sMinX ||
            bboxes[base] > sMaxX ||
            bboxes[base + 3] < sMinY ||
            bboxes[base + 1] > sMaxY
          ) {
            continue;
          }
        }
        const wk = widthKeys[i];
        let arr = byWidth.get(wk);
        if (!arr) {
          arr = [];
          byWidth.set(wk, arr);
          widthSum.set(wk, 0);
        }
        arr.push(i);
        widthSum.set(wk, widthSum.get(wk)! + widths[i]);
        visibleCount += 1;
      }
      if (visibleCount === 0) return;

      const prevAlpha = ctx.globalAlpha;
      if (alpha < 0.999) ctx.globalAlpha = prevAlpha * alpha;
      ctx.lineCap = 'butt';
      ctx.lineJoin = 'round';

      const strokeWidthBuckets = (strokeCol: string, extraW: number): void => {
        ctx.strokeStyle = strokeCol;
        for (const [wk, indices] of byWidth.entries()) {
          const avgW = widthSum.get(wk)! / indices.length;
          ctx.lineWidth = avgW + extraW;
          ctx.beginPath();
          let chunk = 0;
          for (let k = 0; k < indices.length; k += 1) {
            traceLine(ctx, pts[indices[k]]);
            chunk += 1;
            if (chunk >= CANVAS_PATH_CHUNK) {
              ctx.stroke();
              ctx.beginPath();
              chunk = 0;
            }
          }
          if (chunk > 0) ctx.stroke();
        }
      };

      // Subtle warm torchlight corridor halo on underworld arterial/primary corridors
      if (isUnderworld && isPrimaryCorridor) {
        strokeWidthBuckets(palette.torchGlow, Math.max(4, 10 * unitScale));
      }

      strokeWidthBuckets(casingColor, casingDelta);
      strokeWidthBuckets(fillColor, 0);

      if (alpha < 0.999) ctx.globalAlpha = prevAlpha;
      ctx.lineCap = 'round';
    };

    const passageCasingW = lod.isStreetLevel
      ? Math.max(0.16, 0.78 * unitScale)
      : Math.max(0.14, 0.72 * unitScale);
    const alleyCasingW =
      lod.isMacroOverview && alleys.pts.length >= 120
        ? Math.max(0.2, 1.05 * unitScale)
        : Math.max(0.28, 1.45 * unitScale);
    const streetCasingW = Math.max(0.42, 2.1 * unitScale);
    const arterialCasingW = Math.max(0.62, 2.9 * unitScale);

    // L4 pedestrian passages: strictly suppressed at LOD 1 (`< 1.25`) on surface cities,
    // kept visible on subterranean B1 underworld so carved tunnel networks read cleanly at overview!
    if ((!lod.isMacroOverview && lod.passageAlpha > 0.01) || (isUnderworld && passages.pts.length > 0)) {
      drawPreparedCasedTier(
        passages,
        palette.passageCasing,
        palette.passageFill,
        passageCasingW,
        false,
        lod.isMacroOverview ? 0.78 : lod.passageAlpha,
      );
    }
    drawPreparedCasedTier(alleys, palette.alleyCasing, palette.alleyFill, alleyCasingW, false);
    drawPreparedCasedTier(streets, palette.streetCasing, palette.streetFill, streetCasingW, true);
    drawPreparedCasedTier(arterials, palette.arterialCasing, palette.arterialFill, arterialCasingW, true);

    if (groundAvenues.pts.length > 0) {
      drawPreparedCasedTier(
        groundAvenues,
        p11.monumentalParapet,
        p11.monumentalDeck,
        arterialCasingW * 1.15,
        true,
      );
    }

    for (let i = 0; i < rails.length; i += 1) {
      drawStreetRailCanvas(ctx, rails[i], palette, theme, scaleComp, unitScale);
    }

    ctx.restore();
  }

  // 5. Bridges spanning over waterways & stone moat gate causeways
  for (let i = 0; i < layout.waterFeatures.length; i += 1) {
    const bridges = layout.waterFeatures[i].bridges;
    if (!bridges || bridges.length === 0) continue;
    for (let b = 0; b < bridges.length; b += 1) {
      drawBridgeCanvas(ctx, bridges[b], palette, scaleComp, unitScale);
    }
  }
  for (let i = 0; i < wallRings.length; i += 1) {
    if (wallRings[i].hasMoat) {
      drawMoatGateCausewayCanvas(ctx, wallRings[i], palette, scaleComp, unitScale);
    }
  }

}
