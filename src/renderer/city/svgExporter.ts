/**
 * World Map Studio — City Street Layout — Pure-Vector SVG Layers 6–10 Emitters & Top-Level SVG Exporter
 *
 * Pure TypeScript, zero React dependencies.
 */

import type { StreetLayoutScene, ThemeTokens, Vec2 } from '../../schema';
import {
  getBuildingDoorway,
  getBuildingFacets,
  getBuildingJitteredPoly,
  getLod1ThemeBuildingCache,
  getPreparedStreetBuildings,
  type StreetSvgPassContext,
} from './caches';
import { computeTreeCanopyLobes } from './geometry/featureGeometry';
import { resolveDistrictLabelTracking, solveMegacityLabels } from './geometry/labelPlacement';
import { CLASSICAL_SERIF_FONT, resolveStreetZoomLod } from './geometry/lod';
import {
  jitterPolyline,
  pointInRing,
  resolveStreetWallRings,
  resolveWallRingRole,
} from './geometry/ringMath';
import {
  computePitchedRoofFacets,
  computeRoofTileHatchSegments,
  derivePitchedRoofColors,
} from './geometry/roofGeometry';
import { computeStreetLabelPlacements } from './labelsAndAnchors';
import {
  clampVal,
  deriveLandmarkPitchedShades,
  deterministicHash,
  getStreetLayoutPalette,
  landmarkShadowOffset,
  landmarkSizeOrder,
  resolveBuildingShadowOffset,
  resolveLandmarkColors,
  resolveLayoutUnitScale,
  resolveMutedAwningColor,
  resolvePhase11SurfacePalette,
  resolveVerticalLinkColor,
  resolveWallRoleStyle,
  safeColor,
} from './palette';
import {
  computePolygonCentroid,
  scalePolygonAboutCenter,
  type BuildStreetLayoutSvgOptions,
} from './sharedGeometry';
import {
  appendCityMoatsAndWaterSvg,
  appendCityStreetsAndBridgesSvg,
  appendCitySubstrateAndBlocksSvg,
  buildArticulatedLandmarkSvg,
  buildMonumentalStreetsSvg,
  escapeXmlAttr,
  linePathSvg,
  polyPathOffsetSvg,
  polyPathSvg,
  polyPointsSvg,
  sanitizeSvgId,
} from './svgLayers';
import { resolveWallDrawSegments, selectWallBastionPoints } from './wallsAndGates';

/** SVG Pass 6: 3-Tier LOD-aware buildings, market stalls & layered botanical trees. */
export function appendCityBuildingsAndPropsSvg(svg: StreetSvgPassContext): void {
  const { layout, theme, fmt, options, palette, unitScale, lod, parts, hasExplicitTrees } = svg;
  // 6. 3-Tier LOD-Aware Buildings (Canvas <-> SVG visual parity, zero dark waffle at overview!)
  const preparedBuildings = getPreparedStreetBuildings(layout);
  if (preparedBuildings.buildings.length > 0) {
    const { buildings: allBuildings } = preparedBuildings;
    const themeCache = getLod1ThemeBuildingCache(preparedBuildings, palette, theme);
    const { colorTable, colorIdByBldg } = themeCache;
    const shadowParts: string[] = [];
    const contactShadowParts: string[] = [];
    const litByColor = new Map<string, string[]>();
    const shadedByColor = new Map<string, string[]>();
    const strokeByStyle = new Map<string, string[]>();
    const ridgeByColor = new Map<string, string[]>();
    const hipParts: string[] = [];
    const seamParts: string[] = [];
    const doorParts: string[] = [];
    const ultraMicroTileParts: string[] = [];
    const ultraMicroChimneyParts: string[] = [];
    const vaultBevelParts: string[] = [];
    const isTracingTheme = theme.id === 'tracing-overlay' && !palette.isUnderworld;

    const pushBucket = (map: Map<string, string[]>, key: string, seg: string): void => {
      if (!seg) return;
      const arr = map.get(key);
      if (arr) arr.push(seg);
      else map.set(key, [seg]);
    };

    for (let i = 0; i < allBuildings.length; i += 1) {
      const b = allBuildings[i];
      const tier = b.heightTier ?? 1;
      const poly = lod.isStreetLevel ? getBuildingJitteredPoly(preparedBuildings, i) : b.polygon;
      const [rawOx, rawOy] = resolveBuildingShadowOffset(b.heightTier, unitScale);
      const shScale = lod.isMacroOverview ? 0.72 : lod.isStreetLevel ? 1.04 : 0.8;
      const shSeg = polyPathOffsetSvg(poly, rawOx * shScale, rawOy * shScale, fmt);
      if (shSeg) shadowParts.push(shSeg);
      if (lod.isStreetLevel) {
        const csSeg = polyPathOffsetSvg(poly, rawOx * 0.36, rawOy * 0.4, fmt);
        if (csSeg) contactShadowParts.push(csSeg);
      }

      const bD = polyPathSvg(poly, fmt);
      const baseRoof = safeColor(colorTable[colorIdByBldg[i]], '#b38c6e');

      if (lod.isMacroOverview) {
        // LOD 1: silky borderless warm architectural massing on surface, crisp basalt stone walls on B1
        pushBucket(litByColor, baseRoof, bD);
        if (palette.isUnderworld) {
          pushBucket(
            strokeByStyle,
            `${safeColor(palette.buildingStroke, '#7a88a0')}|${fmt(Math.max(0.45, 0.72 * unitScale))}|0.72`,
            bD,
          );
        } else if (isTracingTheme) {
          pushBucket(strokeByStyle, `${safeColor(palette.buildingStroke, '#334155')}|0.22|0.22`, bD);
        }
      } else if (palette.isUnderworld) {
        // Subterranean B1 chambers: flat vaulted basalt stone masonry (zero surface pitched roofs/ridges/doorways!)
        pushBucket(litByColor, baseRoof, bD);
        if (lod.isStreetLevel && poly.length >= 3) {
          const [rcx, rcy] = computePolygonCentroid(poly);
          const insetD = polyPathSvg(scalePolygonAboutCenter(poly, rcx, rcy, 0.78), fmt);
          if (insetD) vaultBevelParts.push(insetD);
        }
        const stroke = safeColor(tier === 3 ? '#9eb2cc' : palette.buildingStroke, '#7a88a0');
        const zoomRef = Math.max(1.25, options.lodZoom ?? 2);
        const sw = fmt(clampVal((lod.isStreetLevel ? 0.72 : 0.45) / zoomRef, 0.04, 0.34));
        const op = fmt(lod.isStreetLevel ? 0.84 : 0.72 * lod.hairlineAlpha);
        pushBucket(strokeByStyle, `${stroke}|${sw}|${op}`, bD);
      } else {
        const shades = derivePitchedRoofColors(baseRoof, theme.id, palette.isUnderworld);
        const facets = getBuildingFacets(preparedBuildings, i, lod.isStreetLevel);
        pushBucket(litByColor, lod.isStreetLevel ? shades.lit : baseRoof, bD);

        if (lod.detailAlpha > 0.04) {
          if (facets.shadedPoly && facets.shadedPoly.length >= 3) {
            pushBucket(shadedByColor, shades.shaded, polyPathSvg(facets.shadedPoly, fmt));
          }
          if (facets.extraParts) {
            for (const part of facets.extraParts) {
              if (part.shadedPoly && part.shadedPoly.length >= 3) {
                pushBucket(shadedByColor, shades.shaded, polyPathSvg(part.shadedPoly, fmt));
              }
            }
          }
        }

        if (lod.isStreetLevel) {
          if (facets.ridge) {
            pushBucket(
              ridgeByColor,
              shades.crest,
              `M${fmt(facets.ridge[0][0])},${fmt(facets.ridge[0][1])}L${fmt(facets.ridge[1][0])},${fmt(facets.ridge[1][1])}`,
            );
          }
          if (facets.hipLines) {
            for (const hl of facets.hipLines) {
              hipParts.push(`M${fmt(hl[0][0])},${fmt(hl[0][1])}L${fmt(hl[1][0])},${fmt(hl[1][1])}`);
            }
          }
          if (facets.extraParts) {
            for (const part of facets.extraParts) {
              if (part.ridge) {
                pushBucket(
                  ridgeByColor,
                  shades.crest,
                  `M${fmt(part.ridge[0][0])},${fmt(part.ridge[0][1])}L${fmt(part.ridge[1][0])},${fmt(part.ridge[1][1])}`,
                );
              }
            }
          }
          const door = getBuildingDoorway(preparedBuildings, i, true);
          if (door) {
            doorParts.push(`M${fmt(door[0][0])},${fmt(door[0][1])}L${fmt(door[1][0])},${fmt(door[1][1])}`);
          }
          if (lod.isUltraMicro && facets.ridge && facets.shadedPoly) {
            const hatchUs = Math.max(0.5, unitScale);
            const segs = computeRoofTileHatchSegments(facets.ridge, facets.shadedPoly, poly, {
              rawPoly: b.polygon,
              minRidgeLen: 2.1 * hatchUs,
              stepSpacing: 2.1 * hatchUs,
              maxSteps: 9,
              maxHatchLen: 2.4 * hatchUs,
              ridgeLenFraction: 0.22,
            });
            for (let s = 0; s < segs.length; s += 1) {
              ultraMicroTileParts.push(
                `M${fmt(segs[s][0][0])},${fmt(segs[s][0][1])}L${fmt(segs[s][1][0])},${fmt(segs[s][1][1])}`,
              );
            }
            const bh = deterministicHash(b.id || `b_${i}`);
            if ((bh & 3) !== 3) {
              const r0 = facets.ridge[0];
              const r1 = facets.ridge[1];
              const rdx = r1[0] - r0[0];
              const rdy = r1[1] - r0[1];
              const rLen = Math.hypot(rdx, rdy);
              if (rLen >= 1.1) {
                const ux = rdx / rLen;
                const uy = rdy / rLen;
                let nx = -uy;
                let ny = ux;
                if ((nx + ny) * Math.SQRT1_2 > 0) {
                  nx = -nx;
                  ny = -ny;
                }
                const halfCh = clampVal(0.24 * hatchUs, 0.1, 0.26);
                const tCh = (bh & 4) === 0 ? 0.3 : 0.7;
                const chX = r0[0] + rdx * tCh - nx * halfCh * 1.15;
                const chY = r0[1] + rdy * tCh - ny * halfCh * 1.15;
                const c0: Vec2 = [chX - ux * halfCh - nx * halfCh, chY - uy * halfCh - ny * halfCh];
                const c1: Vec2 = [chX + ux * halfCh - nx * halfCh, chY + uy * halfCh - ny * halfCh];
                const c2: Vec2 = [chX + ux * halfCh + nx * halfCh, chY + uy * halfCh + ny * halfCh];
                const c3: Vec2 = [chX - ux * halfCh + nx * halfCh, chY - uy * halfCh + ny * halfCh];
                if (
                  pointInRing(c0, poly) &&
                  pointInRing(c1, poly) &&
                  pointInRing(c2, poly) &&
                  pointInRing(c3, poly) &&
                  pointInRing(c0, b.polygon) &&
                  pointInRing(c1, b.polygon) &&
                  pointInRing(c2, b.polygon) &&
                  pointInRing(c3, b.polygon)
                ) {
                  ultraMicroChimneyParts.push(
                    `M${fmt(c0[0])},${fmt(c0[1])}L${fmt(c1[0])},${fmt(c1[1])}L${fmt(c2[0])},${fmt(c2[1])}L${fmt(c3[0])},${fmt(c3[1])}Z`,
                  );
                }
              }
            }
          }
        }

        if (facets.seams) {
          for (const sm of facets.seams) {
            seamParts.push(`M${fmt(sm[0][0])},${fmt(sm[0][1])}L${fmt(sm[1][0])},${fmt(sm[1][1])}`);
          }
        }

        const stroke = safeColor(
          theme.id === 'dark-tactical' && (tier === 3 || b.ringRole === 'palace')
            ? '#c8a86b'
            : palette.buildingStroke,
          '#5c4530',
        );
        const zoomRef = Math.max(1.25, options.lodZoom ?? 2);
        const sw = fmt(
          clampVal((lod.isStreetLevel ? 0.72 : 0.45) / zoomRef, 0.04, 0.34),
        );
        const op = fmt(lod.isStreetLevel ? 0.82 : 0.68 * lod.hairlineAlpha);
        pushBucket(strokeByStyle, `${stroke}|${sw}|${op}`, bD);
      }
    }

    const bldgParts: string[] = [];
    if (shadowParts.length > 0) {
      bldgParts.push(
        `<path d="${shadowParts.join('')}" fill="${safeColor(palette.buildingShadow, 'rgba(64,48,34,0.14)')}" fill-rule="nonzero"/>`,
      );
    }
    if (contactShadowParts.length > 0) {
      bldgParts.push(
        `<path d="${contactShadowParts.join('')}" fill="${safeColor(palette.buildingContactShadow, 'rgba(54,38,24,0.16)')}" fill-rule="nonzero"/>`,
      );
    }
    for (const [color, paths] of litByColor.entries()) {
      bldgParts.push(`<path d="${paths.join('')}" fill="${color}" fill-rule="nonzero"/>`);
    }
    if (shadedByColor.size > 0) {
      const shOpacity = lod.isStreetLevel ? '' : ` fill-opacity="${fmt(lod.detailAlpha * 0.85)}"`;
      for (const [color, paths] of shadedByColor.entries()) {
        bldgParts.push(`<path d="${paths.join('')}" fill="${color}"${shOpacity} fill-rule="nonzero"/>`);
      }
    }
    const svgRidgeW = fmt(Math.max(0.08, 0.24 * unitScale));
    if (hipParts.length > 0) {
      bldgParts.push(
        `<path d="${hipParts.join('')}" fill="none" stroke="${palette.isUnderworld || theme.id === 'dark-tactical' ? 'rgba(12,10,18,0.32)' : 'rgba(72,50,30,0.24)'}" stroke-width="${fmt(Math.max(0.06, 0.16 * unitScale))}" stroke-linecap="round"/>`,
      );
    }
    for (const [crest, segs] of ridgeByColor.entries()) {
      bldgParts.push(
        `<path d="${segs.join('')}" fill="none" stroke="${crest}" stroke-width="${svgRidgeW}" stroke-linecap="round"/>`,
      );
    }
    if (seamParts.length > 0) {
      bldgParts.push(
        `<path d="${seamParts.join('')}" fill="none" stroke="${palette.isUnderworld || theme.id === 'dark-tactical' ? 'rgba(18,16,26,0.42)' : 'rgba(84,58,36,0.34)'}" stroke-width="${svgRidgeW}" stroke-linecap="round"/>`,
      );
    }
    for (const [styleKey, paths] of strokeByStyle.entries()) {
      const [strokeColor, sw, op] = styleKey.split('|');
      bldgParts.push(
        `<path d="${paths.join('')}" fill="none" stroke="${strokeColor}" stroke-opacity="${op}" stroke-width="${sw}" stroke-linejoin="round"/>`,
      );
    }
    if (vaultBevelParts.length > 0) {
      bldgParts.push(
        `<path data-vault-bevel="true" d="${vaultBevelParts.join('')}" fill="none" stroke="${safeColor(palette.buildingRidge, 'rgba(148,163,184,0.28)')}" stroke-width="${fmt(Math.max(0.06, 0.18 * unitScale))}" stroke-linejoin="round"/>`,
      );
    }
    if (doorParts.length > 0) {
      bldgParts.push(
        `<path data-building-doorways="true" d="${doorParts.join('')}" fill="none" stroke="${palette.isUnderworld || theme.id === 'dark-tactical' ? 'rgba(220,196,146,0.55)' : 'rgba(72,50,32,0.62)'}" stroke-width="${fmt(Math.max(0.08, 0.22 * unitScale))}" stroke-linecap="round"/>`,
      );
    }
    if (ultraMicroTileParts.length > 0) {
      bldgParts.push(
        `<path data-ultra-micro-tiles="true" d="${ultraMicroTileParts.join('')}" fill="none" stroke="${palette.isUnderworld || theme.id === 'dark-tactical' ? 'rgba(12,10,18,0.32)' : 'rgba(72,50,30,0.24)'}" stroke-width="${fmt(Math.max(0.04, 0.14 * unitScale))}" stroke-linecap="round"/>`,
      );
    }
    if (ultraMicroChimneyParts.length > 0) {
      bldgParts.push(
        `<path data-ultra-micro-chimneys="true" d="${ultraMicroChimneyParts.join('')}" fill="${palette.isUnderworld || theme.id === 'dark-tactical' ? 'rgba(206,184,142,0.72)' : 'rgba(118,92,68,0.76)'}" fill-rule="nonzero"/>`,
      );
    }
    parts.push(`<g id="street-buildings" data-lod-tier="${lod.tier}">${bldgParts.join('')}</g>`);
  }

  // 6b. Restrained warm bazaar market stalls (`marketStalls`)
  if (layout.marketStalls && layout.marketStalls.length > 0) {
    const stallItems: string[] = [];
    const alt = safeColor(palette.stallStripeAlt, '#f4ecd8');
    const stStroke = safeColor(palette.stallStroke, '#634c36');
    const stShadow = safeColor(palette.buildingShadow, 'rgba(64,48,34,0.14)');
    for (let i = 0; i < layout.marketStalls.length; i += 1) {
      const st = layout.marketStalls[i];
      const sw = Math.max(0.55, st.width);
      const sh = Math.max(0.4, st.height);
      const hw = sw * 0.5;
      const hh = sh * 0.5;
      const shX = Math.min(1.1, sw * 0.16);
      const shY = Math.min(1.25, sh * 0.22);
      const deg = (st.angle * 180) / Math.PI;
      const awning = resolveMutedAwningColor(st.awningColor, theme, palette.isUnderworld);
      const stripeCount = sw >= 4.2 ? 5 : 3;
      const stripeW = sw / stripeCount;
      let stripesSvg = '';
      for (let k = 1; k < stripeCount; k += 2) {
        stripesSvg += `<rect x="${fmt(-hw + k * stripeW)}" y="${fmt(-hh)}" width="${fmt(stripeW)}" height="${fmt(sh)}" fill="${alt}" fill-opacity="${lod.isMacroOverview ? '0.45' : '0.72'}"/>`;
      }
      const borderSvg = lod.isMacroOverview
        ? ''
        : `<rect x="${fmt(-hw)}" y="${fmt(-hh)}" width="${fmt(sw)}" height="${fmt(sh)}" fill="none" stroke="${stStroke}" stroke-opacity="0.58" stroke-width="${fmt(Math.min(Math.min(sw, sh) * 0.14, Math.max(0.12, 0.34 * unitScale)))}"/>`;
      stallItems.push(
        `<g transform="translate(${fmt(st.center[0])},${fmt(st.center[1])}) rotate(${fmt(deg)})">` +
          `<rect x="${fmt(-hw + shX)}" y="${fmt(-hh + shY)}" width="${fmt(sw)}" height="${fmt(sh)}" fill="${stShadow}"/>` +
          `<rect x="${fmt(-hw)}" y="${fmt(-hh)}" width="${fmt(sw)}" height="${fmt(sh)}" fill="${awning}"/>` +
          `${stripesSvg}` +
          `<rect x="${fmt(-hw)}" y="0" width="${fmt(sw)}" height="${fmt(hh)}" fill="#403022" fill-opacity="0.12"/>` +
          borderSvg +
          `</g>`,
      );
    }
    parts.push(`<g id="street-market-stalls">${stallItems.join('')}</g>`);
  }

  // 6c. Organic watercolor sage-olive clustered canopy trees (`trees`: `park` / `avenue` / `grove`)
  if (hasExplicitTrees && layout.trees) {
    const tShadow = safeColor(palette.treeShadow, 'rgba(64,50,34,0.16)');
    const tDark = safeColor(palette.treeCanopyDark, 'rgba(110,128,92,0.56)');
    const tMid = safeColor(palette.treeCanopyMid, 'rgba(134,152,114,0.72)');
    const tLight = safeColor(palette.treeCanopyLight, 'rgba(166,180,142,0.62)');
    const tAve = safeColor(palette.treeAvenueFill, 'rgba(128,146,108,0.70)');
    const tStroke = safeColor(palette.treeStroke, 'rgba(78,94,64,0.40)');
    const baseTreeSw = fmt(Math.max(0.14, 0.34 * unitScale));

    const shadowItems: string[] = [];
    const midItems: string[] = [];
    const aveItems: string[] = [];
    const darkItems: string[] = [];
    const lightItems: string[] = [];
    const outlineItems: string[] = [];

    for (let i = 0; i < layout.trees.length; i += 1) {
      const t = layout.trees[i];
      const [tx, ty] = t.position;
      const geom = computeTreeCanopyLobes(tx, ty, t.radius, i, t.kind);
      const sx = tx + geom.shadowDx;
      const sy = ty + geom.shadowDy;
      for (let li = 0; li < geom.lobes.length; li += 1) {
        const lobe = geom.lobes[li];
        shadowItems.push(`<circle cx="${fmt(sx + lobe.dx)}" cy="${fmt(sy + lobe.dy)}" r="${fmt(lobe.r)}"/>`);
        if (t.kind === 'avenue') {
          aveItems.push(`<circle cx="${fmt(tx + lobe.dx)}" cy="${fmt(ty + lobe.dy)}" r="${fmt(lobe.r * 1.02)}"/>`);
        } else {
          midItems.push(`<circle cx="${fmt(tx + lobe.dx)}" cy="${fmt(ty + lobe.dy)}" r="${fmt(lobe.r * 1.04)}"/>`);
        }
        if (lobe.tone === 'dark') {
          darkItems.push(`<circle cx="${fmt(tx + lobe.dx)}" cy="${fmt(ty + lobe.dy)}" r="${fmt(lobe.r * 0.88)}"/>`);
        } else if (lobe.tone === 'light') {
          lightItems.push(`<circle cx="${fmt(tx + lobe.dx)}" cy="${fmt(ty + lobe.dy)}" r="${fmt(lobe.r * 0.82)}"/>`);
        }
      }
      lightItems.push(
        `<circle cx="${fmt(tx + geom.highlightDx)}" cy="${fmt(ty + geom.highlightDy)}" r="${fmt(geom.highlightR)}"/>`,
      );
      outlineItems.push(
        `<circle cx="${fmt(tx)}" cy="${fmt(ty)}" r="${fmt(Math.max(0.55, t.radius * 0.98))}"/>`,
      );
    }

    const treeGroups: string[] = [];
    if (shadowItems.length > 0) treeGroups.push(`<g fill="${tShadow}">${shadowItems.join('')}</g>`);
    if (midItems.length > 0) treeGroups.push(`<g fill="${tMid}">${midItems.join('')}</g>`);
    if (aveItems.length > 0) treeGroups.push(`<g fill="${tAve}">${aveItems.join('')}</g>`);
    if (darkItems.length > 0) treeGroups.push(`<g fill="${tDark}">${darkItems.join('')}</g>`);
    if (lightItems.length > 0) treeGroups.push(`<g fill="${tLight}">${lightItems.join('')}</g>`);
    if (outlineItems.length > 0) {
      treeGroups.push(
        `<g fill="none" stroke="${tStroke}" stroke-opacity="0.28" stroke-width="${baseTreeSw}">${outlineItems.join('')}</g>`,
      );
    }
    if (treeGroups.length > 0) {
      parts.push(`<g id="street-trees">${treeGroups.join('')}</g>`);
    }
  }

}

/** SVG Pass 7–10: Multi-ring fortifications, monumental bridges, landmarks, vertical links & zero-overlap typography. */
export function appendCityWallsAndTypographySvg(svg: StreetSvgPassContext): void {
  const { layout, theme, fmt, options, palette, unitScale, parts, wallRings, p11, landmarks } = svg;
  // 7. Multi-ring stone fortifications (`walls`, falling back gracefully to `wall`; strictly omitted when empty)
  if (wallRings.length > 0) {
    const allWallItems: string[] = [];

    for (let wi = 0; wi < wallRings.length; wi += 1) {
      const wall = wallRings[wi];
      const role = resolveWallRingRole(wall, wi, wallRings.length);
      const style = resolveWallRoleStyle(role, palette);
      const thickness = Math.max(1.8 * unitScale + 1.1, (wall.thickness || 7) * style.thicknessMult);
      const hasRiverSegments = Array.isArray(wall.segments) && wall.segments.some((s) => s.length >= 2);
      const rawSegments = resolveWallDrawSegments(wall, thickness, unitScale);
      const wallAmp = clampVal(0.48 * unitScale, 0.2, 0.62);
      const segments = rawSegments.map((seg, si) =>
        jitterPolyline(seg, `wall_${role}_${si}_${seg.length}`, wallAmp, 16, false),
      );
      const bastions =
        wall.bastions && wall.bastions.length > 0
          ? wall.bastions
          : hasRiverSegments
            ? []
            : selectWallBastionPoints(wall.outerRing, wall.gates, thickness, unitScale);
      const ringItems: string[] = [];
      const wShX = 2.4 * unitScale;
      const wShY = 2.9 * unitScale;

      if (segments.length > 0) {
        const wallD = segments.map((s) => linePathSvg(s, fmt)).filter(Boolean).join('');
        const shadowD = segments
          .map((s) => linePathSvg(s.map((p) => [p[0] + wShX, p[1] + wShY] as Vec2), fmt))
          .filter(Boolean)
          .join('');
        if (shadowD) {
          ringItems.push(
            `<path d="${shadowD}" fill="none" stroke="${safeColor(palette.wallShadow, 'rgba(54,40,26,0.24)')}" stroke-width="${fmt(thickness + Math.max(0.8, 2.6 * unitScale))}" stroke-linejoin="round"/>`,
          );
        }
        if (wallD) {
          const dashStr = style.isPalace
            ? `${fmt(Math.max(1.5, 5.4 * unitScale))} ${fmt(Math.max(1.2, 3.0 * unitScale))}`
            : `${fmt(Math.max(1.3, 3.8 * unitScale))} ${fmt(Math.max(1.3, 3.8 * unitScale))}`;
          ringItems.push(
            `<path d="${wallD}" fill="none" stroke="${safeColor(style.outer, '#4e3d2e')}" stroke-width="${fmt(thickness + Math.max(0.55, 1.45 * unitScale))}" stroke-linejoin="round"/>`,
            `<path d="${wallD}" fill="none" stroke="${safeColor(style.core, '#8f775e')}" stroke-width="${fmt(Math.max(0.95, thickness - Math.max(0.28, 0.55 * unitScale)))}" stroke-linejoin="round"/>`,
            `<path d="${wallD}" fill="none" stroke="${safeColor(style.crest, '#c4b296')}" stroke-opacity="0.72" stroke-width="${fmt(Math.max(0.32, thickness * (style.isPalace ? 0.24 : 0.18)))}" stroke-dasharray="${dashStr}" stroke-linejoin="round"/>`,
          );
        }
      }

      const bastionR = Math.max(1.5, thickness * (style.isInner ? 0.68 : 0.62));
      const bShX = 1.9 * unitScale;
      const bShY = 2.1 * unitScale;
      const tFill = safeColor(style.towerFill, '#baa688');
      const tStroke = safeColor(style.towerStroke, '#47301c');
      const wShadow = safeColor(palette.wallShadow, 'rgba(58,38,20,0.28)');
      const crestColor = safeColor(style.crest, '#7b5f42');
      const tSw = fmt(Math.max(0.38, 1.35 * unitScale));

      for (const [bx, by] of bastions) {
        if (style.isPalace) {
          const sq = bastionR * 1.02;
          ringItems.push(
            `<rect x="${fmt(bx - sq + bShX)}" y="${fmt(by - sq + bShY)}" width="${fmt(sq * 2)}" height="${fmt(sq * 2)}" fill="${wShadow}"/>`,
            `<rect x="${fmt(bx - sq)}" y="${fmt(by - sq)}" width="${fmt(sq * 2)}" height="${fmt(sq * 2)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>`,
            `<rect x="${fmt(bx - sq * 0.54)}" y="${fmt(by - sq * 0.54)}" width="${fmt(sq * 1.08)}" height="${fmt(sq * 1.08)}" fill="none" stroke="${crestColor}" stroke-width="${fmt(Math.max(0.3, 1.0 * unitScale))}"/>`,
          );
        } else {
          ringItems.push(
            `<circle cx="${fmt(bx + bShX)}" cy="${fmt(by + bShY)}" r="${fmt(bastionR)}" fill="${wShadow}"/>`,
            `<circle cx="${fmt(bx)}" cy="${fmt(by)}" r="${fmt(bastionR)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>`,
          );
          if (style.isInner) {
            ringItems.push(
              `<circle cx="${fmt(bx)}" cy="${fmt(by)}" r="${fmt(bastionR * 0.54)}" fill="none" stroke="${crestColor}" stroke-width="${fmt(Math.max(0.28, 0.92 * unitScale))}"/>`,
            );
          }
        }
      }

      const span = Math.max(5.2, Math.max(12.5 * unitScale, thickness * 1.48));
      const towerR = Math.max(2.35, thickness * (style.isInner ? 0.72 : 0.66));
      const railGap = Math.max(0.8, 2.4 * unitScale);
      for (const gate of wall.gates) {
        const deg = (gate.angle * 180) / Math.PI;
        const accent = safeColor(
          gate.kind === 'rail_gate'
            ? palette.railGateAccent
            : gate.kind === 'harbor_gate'
              ? palette.harborGateAccent
              : style.isPalace
                ? palette.palaceWallCrest
                : palette.gateStroke,
          '#4c331e',
        );
        const extraMark =
          gate.kind === 'rail_gate'
            ? `<path d="M${fmt(-towerR * 1.35)},${fmt(-railGap)}L${fmt(towerR * 1.35)},${fmt(-railGap)}M${fmt(-towerR * 1.35)},${fmt(railGap)}L${fmt(towerR * 1.35)},${fmt(railGap)}" fill="none" stroke="${accent}" stroke-width="${fmt(Math.max(0.35, 1.25 * unitScale))}" stroke-linecap="round"/>`
            : gate.kind === 'harbor_gate'
              ? `<path d="M${fmt(towerR * 0.2)},${fmt(-span * 0.45)}L${fmt(towerR * 0.9)},0L${fmt(towerR * 0.2)},${fmt(span * 0.45)}" fill="none" stroke="${accent}" stroke-width="${fmt(Math.max(0.35, 1.25 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`
              : '';
        const towerShapes = style.isPalace
          ? `<rect x="${fmt(-towerR * 1.05)}" y="${fmt(-span - towerR * 1.05)}" width="${fmt(towerR * 2.1)}" height="${fmt(towerR * 2.1)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>` +
            `<rect x="${fmt(-towerR * 1.05)}" y="${fmt(span - towerR * 1.05)}" width="${fmt(towerR * 2.1)}" height="${fmt(towerR * 2.1)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>`
          : `<circle cx="0" cy="${fmt(-span)}" r="${fmt(towerR)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>` +
            `<circle cx="0" cy="${fmt(span)}" r="${fmt(towerR)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>`;
        const jambHalfY = Math.max(1.5, span - towerR * 0.72);
        ringItems.push(
          `<g id="street-gate-${sanitizeSvgId(gate.id)}" data-gate-kind="${escapeXmlAttr(gate.kind)}" transform="translate(${fmt(gate.position[0])},${fmt(gate.position[1])}) rotate(${fmt(deg)})">` +
            `<path d="M${fmt(-towerR * 0.65)},${fmt(-jambHalfY)}L${fmt(towerR * 0.65)},${fmt(-jambHalfY)}M${fmt(-towerR * 0.65)},${fmt(jambHalfY)}L${fmt(towerR * 0.65)},${fmt(jambHalfY)}" fill="none" stroke="${safeColor(style.outer, '#4e3d2e')}" stroke-width="${fmt(Math.max(0.28, 0.85 * unitScale))}"/>` +
            `${towerShapes}` +
            `<path d="M${fmt(-towerR * 0.55)},${fmt(-span + towerR * 0.5)}Q${fmt(towerR * 0.48)},0 ${fmt(-towerR * 0.55)},${fmt(span - towerR * 0.5)}" fill="none" stroke="${accent}" stroke-width="${fmt(Math.max(0.55, 2.0 * unitScale))}" stroke-linecap="round"/>` +
            `${extraMark}</g>`,
        );
      }

      if (Array.isArray(wall.watergateTowers) && wall.watergateTowers.length > 0) {
        const wtR = Math.max(2.2, thickness * 0.95);
        for (const [wx, wy] of wall.watergateTowers) {
          ringItems.push(
            `<g data-watergate-tower="true">` +
              `<circle cx="${fmt(wx + bShX * 1.15)}" cy="${fmt(wy + bShY * 1.15)}" r="${fmt(wtR * 1.06)}" fill="${wShadow}"/>` +
              `<circle cx="${fmt(wx)}" cy="${fmt(wy)}" r="${fmt(wtR)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${fmt(Math.max(0.42, 1.35 * unitScale))}"/>` +
              `<circle cx="${fmt(wx)}" cy="${fmt(wy)}" r="${fmt(wtR * 0.54)}" fill="${crestColor}" fill-opacity="0.72" stroke="${tStroke}" stroke-opacity="0.65" stroke-width="${fmt(Math.max(0.24, 0.75 * unitScale))}"/>` +
              `<circle cx="${fmt(wx - wtR * 0.14)}" cy="${fmt(wy - wtR * 0.14)}" r="${fmt(Math.max(0.45, wtR * 0.18))}" fill="#e8dec5"/>` +
              `</g>`,
          );
        }
      }

      if (ringItems.length > 0) {
        allWallItems.push(
          `<g id="street-wall-ring-${wi}" data-ring-role="${escapeXmlAttr(role)}">${ringItems.join('')}</g>`,
        );
      }
    }

    if (allWallItems.length > 0) {
      parts.push(`<g id="street-wall">${allWallItems.join('')}</g>`);
    }
  }

  // 7b. Dedicated elevated monumental bridges / viaducts / grand avenues SVG layer
  if (layout.streets.length > 0) {
    const monSvg = buildMonumentalStreetsSvg(layout.streets, p11, theme, fmt, unitScale);
    if (monSvg) {
      parts.push(monSvg);
    }
  }

  // 8. Global Zero-Overlap Typography Solver (Landmarks + Vertical Links + District Labels)
  const labelSolution = solveMegacityLabels(layout, {
    sceneWidth: options.sceneWidth,
    sceneHeight: options.sceneHeight,
    scaleComp: 1,
    nameOverrides: options.landmarkNameOverrides,
  });

  // 8a. Crisp classical serif district labels with generous soft parchment halo
  if (labelSolution.districts.length > 0) {
    const distFamily = escapeXmlAttr(
      theme.id === 'modern-atlas'
        ? theme.typography.sansFamily
        : CLASSICAL_SERIF_FONT,
    );
    const distFill = safeColor(palette.districtLabelFill, 'rgba(66,44,26,0.88)');
    const distHalo = safeColor(palette.districtLabelHalo, 'rgba(241,232,212,0.88)');
    const distItems = labelSolution.districts.map((dl, idx) => {
      const tracking = fmt(resolveDistrictLabelTracking(dl.label.name, 1));
      const zoneAttr = dl.label.zoneArchetype
        ? ` data-zone-archetype="${escapeXmlAttr(dl.label.zoneArchetype)}"`
        : '';
      return `<text id="street-district-${idx}" data-district-kind="${escapeXmlAttr(dl.label.kind)}"${zoneAttr} x="${fmt(dl.position[0])}" y="${fmt(dl.position[1])}" text-anchor="middle" dominant-baseline="central" font-family="${distFamily}" font-size="${fmt(dl.fontSize)}" font-weight="700" letter-spacing="${tracking}" fill="${distFill}" stroke="${distHalo}" stroke-width="4.8" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(dl.label.name)}</text>`;
    });
    parts.push(`<g id="street-district-labels">${distItems.join('')}</g>`);
  }

  // 8b. 16-Category Copperplate Hand-Inked Architectural Landmarks (ZERO plastic sticker badges!)
  if (landmarks.length > 0) {
    const orderedLandmarks = [...landmarks].sort(
      (a, b) => landmarkSizeOrder(a.size) - landmarkSizeOrder(b.size) || a.id.localeCompare(b.id),
    );
    const lmItems: string[] = [];
    const labelFontFamily = escapeXmlAttr(
      theme.id === 'modern-atlas'
        ? theme.typography.sansFamily
        : CLASSICAL_SERIF_FONT,
    );

    for (const lm of orderedLandmarks) {
      const colors = resolveLandmarkColors(lm, palette, theme);
      const [shX, shY] = landmarkShadowOffset(lm.size, unitScale);
      const wingShades = deriveLandmarkPitchedShades(colors.wingRoof, theme.id, palette.isUnderworld);
      const mainShades = deriveLandmarkPitchedShades(colors.roof, theme.id, palette.isUnderworld);
      const pieces: string[] = [];

      if (lm.courtyard && lm.courtyard.length >= 3) {
        const dash = lm.category === 'black_market' ? ' stroke-dasharray="4 3"' : '';
        const cStroke = safeColor(
          lm.size === 'monumental' || lm.category === 'palace' || lm.category === 'black_market'
            ? colors.accent
            : palette.landmarkCourtyardStroke,
          '#735638',
        );
        pieces.push(
          `<polygon data-landmark-part="courtyard" points="${polyPointsSvg(lm.courtyard, fmt)}" fill="${safeColor(colors.courtyard, '#e4d7b8')}" stroke="${cStroke}" stroke-width="${lm.size === 'monumental' ? '1.85' : '1.35'}" stroke-linejoin="round"${dash}/>`,
        );
      }

      if (lm.wings && lm.wings.length > 0) {
        for (const wing of lm.wings) {
          if (wing.length < 3) continue;
          const wingFacets = computePitchedRoofFacets(wing);
          pieces.push(
            `<polygon data-landmark-part="wing-shadow" points="${polyPointsSvg(wing, fmt, shX * 0.72, shY * 0.72)}" fill="${safeColor(palette.buildingShadow, 'rgba(68,46,24,0.24)')}"/>`,
            `<polygon data-landmark-part="wing" points="${polyPointsSvg(wing, fmt)}" fill="${safeColor(wingShades.lit, '#8f5b3a')}" stroke="${safeColor(palette.buildingStroke, '#4a321e')}" stroke-width="1.15" stroke-linejoin="round"/>`,
          );
          if (wingFacets.shadedPoly && wingFacets.shadedPoly.length >= 3) {
            pieces.push(
              `<polygon points="${polyPointsSvg(wingFacets.shadedPoly, fmt)}" fill="${safeColor(wingShades.shaded, '#74482c')}"/>`,
            );
          }
          if (wingFacets.ridge) {
            pieces.push(
              `<line x1="${fmt(wingFacets.ridge[0][0])}" y1="${fmt(wingFacets.ridge[0][1])}" x2="${fmt(wingFacets.ridge[1][0])}" y2="${fmt(wingFacets.ridge[1][1])}" stroke="${safeColor(wingShades.crest, 'rgba(255,248,232,0.5)')}" stroke-width="0.9" stroke-linecap="round"/>`,
            );
          }
        }
      }

      if (lm.footprint.length >= 3) {
        pieces.push(
          buildArticulatedLandmarkSvg(
            lm,
            colors,
            mainShades,
            wingShades,
            palette,
            theme,
            shX,
            shY,
            fmt,
          ),
        );
      }

      lmItems.push(
        `<g id="street-landmark-${sanitizeSvgId(lm.id)}" data-landmark-id="${escapeXmlAttr(lm.id)}" data-entity-id="${escapeXmlAttr(lm.entityId)}" data-landmark-category="${escapeXmlAttr(lm.category)}" data-landmark-size="${escapeXmlAttr(lm.size)}">${pieces.join('')}</g>`,
      );
    }

    // ZERO engineering leader lines & ZERO rectangular callout boxes — classical serif titles with wide soft parchment halo!
    const fill = safeColor(palette.landmarkLabelFill, '#2c1c0f');
    const halo = safeColor(palette.landmarkLabelHalo, 'rgba(241,232,212,0.88)');
    for (const item of labelSolution.landmarks) {
      lmItems.push(
        `<text id="street-landmark-label-${sanitizeSvgId(item.landmark.id)}" data-landmark-id="${escapeXmlAttr(item.landmark.id)}" x="${fmt(item.anchor[0])}" y="${fmt(item.anchor[1])}" text-anchor="middle" dominant-baseline="central" font-family="${labelFontFamily}" font-size="${fmt(item.fontSize)}" font-weight="${item.fontWeight}" fill="${fill}" stroke="${halo}" stroke-width="4.8" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(item.displayName)}</text>`,
      );
    }

    parts.push(`<g id="street-landmarks">${lmItems.join('')}</g>`);
  }

  // 9. Vertical Connectivity Facilities (`stairway` / `elevator` / `ramp` / `portal`)
  if (labelSolution.verticalLinks.length > 0) {
    const linkItems: string[] = [];
    const sansFont = escapeXmlAttr(theme.typography.sansFamily);
    for (const placedLink of labelSolution.verticalLinks) {
      const link = placedLink.link;
      const [lx, ly] = link.position;
      const r = placedLink.iconRadius;
      const accent = safeColor(resolveVerticalLinkColor(link.kind, palette, theme), '#b45309');
      const bg = safeColor(palette.verticalLinkBg, '#fbf5e6');
      const stroke = safeColor(palette.verticalLinkStroke, '#593d23');
      const textFill = safeColor(palette.verticalLinkText, '#2c1b0e');
      let shapeSvg = '';

      if (link.kind === 'elevator') {
        const cage = r * 0.46;
        shapeSvg =
          `<polygon points="0,${fmt(-r * 1.15)} ${fmt(r * 1.15)},0 0,${fmt(r * 1.15)} ${fmt(-r * 1.15)},0" fill="${bg}" stroke="${accent}" stroke-width="1.7"/>` +
          `<rect x="${fmt(-cage)}" y="${fmt(-cage)}" width="${fmt(cage * 2)}" height="${fmt(cage * 2)}" fill="none" stroke="${stroke}" stroke-width="1.1"/>` +
          `<path d="M${fmt(-cage)},${fmt(-cage)}L${fmt(cage)},${fmt(cage)}M${fmt(cage)},${fmt(-cage)}L${fmt(-cage)},${fmt(cage)}" fill="none" stroke="${stroke}" stroke-width="1"/>`;
      } else if (link.kind === 'portal') {
        const sp = r * 0.42;
        shapeSvg =
          `<circle cx="0" cy="0" r="${fmt(r * 1.35)}" fill="${accent}" fill-opacity="0.2"/>` +
          `<circle cx="0" cy="0" r="${fmt(r)}" fill="${bg}" stroke="${accent}" stroke-width="1.75"/>` +
          `<circle cx="0" cy="0" r="${fmt(r * 0.64)}" fill="none" stroke="${accent}" stroke-width="1.1" stroke-dasharray="2.6 2.2"/>` +
          `<polygon points="0,${fmt(-sp)} ${fmt(sp * 0.35)},${fmt(-sp * 0.35)} ${fmt(sp)},0 ${fmt(sp * 0.35)},${fmt(sp * 0.35)} 0,${fmt(sp)} ${fmt(-sp * 0.35)},${fmt(sp * 0.35)} ${fmt(-sp)},0 ${fmt(-sp * 0.35)},${fmt(-sp * 0.35)}" fill="${accent}"/>`;
      } else if (link.kind === 'ramp') {
        shapeSvg =
          `<rect x="${fmt(-r)}" y="${fmt(-r * 0.88)}" width="${fmt(r * 2)}" height="${fmt(r * 1.76)}" rx="3.5" fill="${bg}" stroke="${accent}" stroke-width="1.7"/>` +
          `<polygon points="${fmt(-r * 0.58)},${fmt(r * 0.42)} ${fmt(r * 0.58)},${fmt(-r * 0.38)} ${fmt(r * 0.58)},${fmt(r * 0.42)}" fill="none" stroke="${accent}" stroke-width="1.4" stroke-linejoin="round"/>`;
      } else {
        let treadsD = '';
        for (let s = 0; s < 4; s += 1) {
          const sy = -r * 0.52 + s * (r * 0.34);
          const half = r * (0.44 + s * 0.06);
          treadsD += `M${fmt(-half)},${fmt(sy)}L${fmt(half)},${fmt(sy)}`;
        }
        shapeSvg =
          `<rect x="${fmt(-r * 0.95)}" y="${fmt(-r * 0.95)}" width="${fmt(r * 1.9)}" height="${fmt(r * 1.9)}" rx="3.5" fill="${bg}" stroke="${accent}" stroke-width="1.7"/>` +
          `<path d="${treadsD}" fill="none" stroke="${stroke}" stroke-width="1.2" stroke-linecap="round"/>`;
      }

      const [px, py] = placedLink.pillCenter;
      const pillW = placedLink.pillWidth;
      const pillH = placedLink.pillHeight;

      linkItems.push(
        `<g id="street-vlink-${sanitizeSvgId(link.id)}" data-vlink-kind="${escapeXmlAttr(link.kind)}" data-vlink-dir="${escapeXmlAttr(link.direction)}" data-to-layer="${escapeXmlAttr(link.toLayerId)}">` +
          `<g transform="translate(${fmt(lx)},${fmt(ly)})">${shapeSvg}</g>` +
          `<rect x="${fmt(px - pillW * 0.5)}" y="${fmt(py - pillH * 0.5)}" width="${fmt(pillW)}" height="${fmt(pillH)}" rx="${fmt(pillH * 0.45)}" fill="${bg}" fill-opacity="0.92" stroke="${accent}" stroke-width="1.1"/>` +
          `<text x="${fmt(px)}" y="${fmt(py)}" text-anchor="middle" dominant-baseline="central" font-family="${sansFont}" font-size="9.2" font-weight="600" fill="${textFill}">${escapeXmlAttr(placedLink.caption)}</text>` +
          `</g>`,
      );
    }
    parts.push(`<g id="street-vertical-links">${linkItems.join('')}</g>`);
  }

  // 10. Tangent-Aligned Upright Curved Street Names `<text transform="translate(...) rotate(...)">`
  if (layout.streets.length > 0) {
    const streetLabels = computeStreetLabelPlacements(
      layout.streets,
      labelSolution.obstacleBoxes,
      labelSolution.landmarkCenters,
      1,
      labelSolution.obstacleField,
    );
    if (streetLabels.length > 0) {
      const streetFamily = escapeXmlAttr(
        theme.id === 'modern-atlas'
          ? theme.typography.sansFamily
          : CLASSICAL_SERIF_FONT,
      );
      const fill = safeColor(palette.streetLabelFill, '#422c19');
      const halo = safeColor(palette.streetLabelHalo, 'rgba(241,232,212,0.88)');
      const nameItems = streetLabels.map(
        (sl) =>
          `<text id="street-name-${sanitizeSvgId(sl.streetId)}" data-street-id="${escapeXmlAttr(sl.streetId)}" data-landmark-street="${sl.isLandmarkStreet ? 'true' : 'false'}" transform="translate(${fmt(sl.position[0])},${fmt(sl.position[1])}) rotate(${fmt(sl.angleDeg)})" text-anchor="middle" dominant-baseline="central" font-family="${streetFamily}" font-size="${fmt(sl.fontSize)}" font-weight="${sl.isLandmarkStreet ? '600' : '500'}" font-style="italic" fill="${fill}" fill-opacity="${sl.isLandmarkStreet ? '0.96' : '0.86'}" stroke="${halo}" stroke-width="4.0" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(sl.name)}</text>`,
      );
      parts.push(`<g id="street-names">${nameItems.join('')}</g>`);
    }
  }

}

/**
 * Builds the pure-vector SVG inner content for `<g id="layer-street-layout">`.
 * Emits tiered terrace cliffs, organic farms, gate suburbs, moats (`nonzero`), water +
 * sailboats, urban blocks, multi-hierarchy streets, bridges, 2.5D two-facet pitched-roof
 * buildings, market stalls, layered trees, multi-ring fortifications (`walls`), 16-category
 * composite landmarks (`<polygon>` + 2.5D roof shading + micro-badges + leader lines +
 * zero-overlap `<text>`), district labels, vertical connectivity facilities, and upright
 * tangent-rotated street names `<text>`.
 * Strictly zero `<image>`, zero `<script>`, zero `on*=`, always `nonzero` fill rule.
 */
export function buildStreetLayoutSvg(
  layout: StreetLayoutScene,
  theme: ThemeTokens,
  fmt: (n: number) => string,
  options: BuildStreetLayoutSvgOptions = {},
): string {
  const palette = getStreetLayoutPalette(theme, layout);
  const unitScale = resolveLayoutUnitScale(layout);
  const lod = resolveStreetZoomLod(options.lodZoom ?? 1);
  const parts: string[] = [];
  const wallRings = resolveStreetWallRings(layout);
  const suburbZones = layout.suburbZones ?? [];
  const hasExplicitTrees = Array.isArray(layout.trees) && layout.trees.length > 0;
  const p11 = resolvePhase11SurfacePalette(theme, palette.isUnderworld);
  const landmarks = layout.landmarks ?? [];

  const svg: StreetSvgPassContext = {
    layout,
    theme,
    fmt,
    options,
    palette,
    unitScale,
    lod,
    parts,
    wallRings,
    suburbZones,
    hasExplicitTrees,
    p11,
    landmarks,
  };

  appendCitySubstrateAndBlocksSvg(svg);
  appendCityMoatsAndWaterSvg(svg);
  appendCityStreetsAndBridgesSvg(svg);
  appendCityBuildingsAndPropsSvg(svg);
  appendCityWallsAndTypographySvg(svg);

  return parts.join('');
}
