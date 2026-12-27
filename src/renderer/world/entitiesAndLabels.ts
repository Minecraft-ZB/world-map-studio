/**
 * World Map Studio — World Canvas Renderer — Safe Insets, Onion-Skin Overlays, Vertical Portals & Canvas Labels
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  BBox,
  LayerVisibility,
  RenderScene,
  SettlementEntity,
  StreetLayoutScene,
  ThemeTokens,
  VerticalPortal,
  ViewportTransform,
  ZLayerKind,
} from '../../schema';
import {
  isUnderworldStreetLayout,
  renderStreetLayoutOnionSkinToContext,
} from '../drawStreetLayout';
import {
  getLabelLetterSpacing,
  resolveOverworldLabelHaloWidth,
  type PositionedLabel,
} from '../labels';
import type { ZoomLodTier } from '../viewport';
import {
  clamp,
  traceLandmassPaths,
  tracePolygonRing,
  type CanvasOnionSkinOptions,
  type CanvasSafeInsets,
} from './shared';

export function computeNorthSafeTopWorld(
  viewport: ViewportTransform,
  sceneHeight: number,
  safeInsets?: CanvasSafeInsets,
): number {
  const minScreenTop = Math.max(166, (safeInsets?.top ?? 0) + 118);
  const worldNeeded =
    (minScreenTop - viewport.ty) / Math.max(0.25, Number.isFinite(viewport.scale) ? viewport.scale : 1);
  return clamp(worldNeeded, 84, Math.max(170, sceneHeight * 0.24));
}

export function computeSouthSafeBottomWorld(
  viewport: ViewportTransform,
  sceneHeight: number,
  safeInsets?: CanvasSafeInsets,
): number {
  const minScreenBottom = Math.max(88, (safeInsets?.bottom ?? 0) + 74);
  const safeScale = Math.max(0.25, Number.isFinite(viewport.scale) ? viewport.scale : 1);
  const maxAllowedScreenY = Math.max(0, viewport.viewportHeight - minScreenBottom);
  const worldBottomLimit = (maxAllowedScreenY - viewport.ty) / safeScale;
  const worldNeeded = sceneHeight - worldBottomLimit;
  return clamp(worldNeeded, 0, Math.max(96, sceneHeight * 0.14));
}

export function buildLandmarkNameOverrideMap(
  settlements?: readonly SettlementEntity[],
): Map<string, string> | undefined {
  if (!settlements || settlements.length === 0) return undefined;
  const map = new Map<string, string>();
  for (let i = 0; i < settlements.length; i += 1) {
    const s = settlements[i];
    if (s.name.trim()) {
      map.set(s.id, s.name.trim());
    }
  }
  return map.size > 0 ? map : undefined;
}

export function buildStreetCacheSignature(
  scene: RenderScene,
  landmarkNameOverrides?: ReadonlyMap<string, string>,
): string {
  const sl = scene.streetLayout;
  if (!sl) return 'none';
  const tm = sl.tierMeta;
  const lmCount = sl.landmarks?.length ?? 0;
  const vlCount = sl.verticalLinks?.length ?? 0;
  const subCount = sl.suburbZones?.length ?? 0;
  const stallCount = sl.marketStalls?.length ?? 0;
  const treeCount = sl.trees?.length ?? 0;
  const distCount = sl.districtLabels?.length ?? 0;
  const wfCount = sl.waterFeatures.length;
  let bldgCount = 0;
  for (let i = 0; i < sl.blocks.length; i += 1) {
    bldgCount += sl.blocks[i].buildings.length;
  }
  if (sl.suburbZones) {
    for (let i = 0; i < sl.suburbZones.length; i += 1) {
      bldgCount += sl.suburbZones[i].buildings.length;
    }
  }
  const activeWalls = Array.isArray(sl.walls) ? sl.walls : sl.wall ? [sl.wall] : [];
  const wallSig = activeWalls
    .map(
      (w) =>
        `${w.ringRole ?? 'r'}:${w.outerRing.length}:${w.gates.length}:${w.hasMoat ? 1 : 0}:${w.bastions?.length ?? 0}`,
    )
    .join(';');
  let nameSig = '';
  if (sl.landmarks && sl.landmarks.length > 0) {
    nameSig = sl.landmarks
      .map((lm) => `${lm.id}:${landmarkNameOverrides?.get(lm.entityId) ?? lm.name}`)
      .join(',');
  }
  return `${scene.activeZLayerId ?? ''}|${sl.style}|phase:${sl.structure?.phase??""}|m:${sl.morphology ?? ''}|mu:${sl.metersPerUnit ?? ''}|fs:${sl.fineBuildingSeed ?? ''}|cs:${sl.cityScale ?? ''}|pr:${sl.prosperity ?? ''}|${tm?.layerId ?? ''}|z:${tm?.zIndex ?? 0}|r:${tm?.radiusRatio ?? 1}|${scene.seed}|b:${sl.blocks.length}|bg:${bldgCount}|s:${sl.streets.length}|w:${wfCount}|wl:${wallSig}|sb:${subCount}|ms:${stallCount}|tr:${treeCount}|dl:${distCount}|lm:${lmCount}|vl:${vlCount}|n:${nameSig}`;
}

export function filterUncoveredVerticalPortals(
  portals: readonly VerticalPortal[],
  streetLayout?: StreetLayoutScene,
): readonly VerticalPortal[] {
  const links = streetLayout?.verticalLinks;
  if (!links || links.length === 0) return portals;
  return portals.filter((portal) => {
    for (let i = 0; i < links.length; i += 1) {
      const lp = links[i].position;
      if (Math.hypot(portal.position[0] - lp[0], portal.position[1] - lp[1]) <= 14) {
        return false;
      }
    }
    return true;
  });
}

function inferStreetLayoutZIndex(layerId: string, layout: StreetLayoutScene): number {
  if (layout.tierMeta && Number.isFinite(layout.tierMeta.zIndex)) {
    return layout.tierMeta.zIndex;
  }
  const lower = layerId.toLowerCase();
  const bMatch = lower.match(/b(\d+)/);
  if (bMatch) return -Number(bMatch[1]);
  const fMatch = lower.match(/(\d+)f/);
  if (fMatch) return Number(fMatch[1]) - 1;
  return 0;
}

/**
 * Resolves the target reference `StreetLayoutScene` when multi-tier city onion-skin
 * is enabled: prefers explicit `onionSkin.targetZLayerId`, then `referenceLayer.id`,
 * and otherwise auto-falls back to the immediately adjacent lower tier (`zIndex - 1`)
 * or main ground floor (`floor-1f`).
 */
export function resolveOnionSkinStreetLayout(
  scene: RenderScene,
  onionSkin: CanvasOnionSkinOptions,
  activeLayerId?: string,
): StreetLayoutScene | null {
  const byLayer = scene.streetLayoutsByLayer;
  if (!byLayer) return null;

  const currentId =
    activeLayerId ?? scene.activeZLayerId ?? scene.streetLayout?.tierMeta?.layerId ?? '';

  if (
    onionSkin.targetZLayerId &&
    onionSkin.targetZLayerId !== currentId &&
    byLayer[onionSkin.targetZLayerId]
  ) {
    return byLayer[onionSkin.targetZLayerId];
  }

  if (
    onionSkin.referenceLayer?.id &&
    onionSkin.referenceLayer.id !== currentId &&
    byLayer[onionSkin.referenceLayer.id]
  ) {
    return byLayer[onionSkin.referenceLayer.id];
  }

  const candidates = Object.entries(byLayer).filter(([id]) => id !== currentId);
  if (candidates.length === 0) return null;

  const currentZ = scene.streetLayout
    ? inferStreetLayoutZIndex(currentId, scene.streetLayout)
    : 0;

  if (currentZ > 0) {
    const lowerTiers = candidates
      .map(([id, sl]) => ({ id, sl, z: inferStreetLayoutZIndex(id, sl) }))
      .filter((item) => item.z < currentZ)
      .sort((a, b) => b.z - a.z);
    if (lowerTiers.length > 0) return lowerTiers[0].sl;
  } else if (currentZ < 0) {
    const aboveTiers = candidates
      .map(([id, sl]) => ({ id, sl, z: inferStreetLayoutZIndex(id, sl) }))
      .filter((item) => item.z > currentZ)
      .sort((a, b) => a.z - b.z);
    const ground = aboveTiers.find((item) => item.z === 0);
    if (ground) return ground.sl;
    if (aboveTiers.length > 0) return aboveTiers[0].sl;
  } else {
    // Ground floor (z === 0): prefer immediately below (B1), otherwise immediately above (2F)
    const sortedBelow = candidates
      .map(([id, sl]) => ({ id, sl, z: inferStreetLayoutZIndex(id, sl) }))
      .filter((item) => item.z < 0)
      .sort((a, b) => b.z - a.z);
    if (sortedBelow.length > 0) return sortedBelow[0].sl;
    const sortedAbove = candidates
      .map(([id, sl]) => ({ id, sl, z: inferStreetLayoutZIndex(id, sl) }))
      .filter((item) => item.z > 0)
      .sort((a, b) => a.z - b.z);
    if (sortedAbove.length > 0) return sortedAbove[0].sl;
  }

  if (currentId !== 'floor-1f' && byLayer['floor-1f']) {
    return byLayer['floor-1f'];
  }
  return candidates[0][1];
}

/**
 * Renders translucent onion-skin reference geometry (multi-tier city street layout,
 * surface coastlines/routes/cities, or an explicit reference floor Z-layer) at
 * `opacity` in `[0, 0.6]` so users can align vertical layers cleanly.
 */
export function drawOnionSkinOverlay(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  onionSkin: CanvasOnionSkinOptions,
  activeZKind: ZLayerKind,
  scaleComp: number,
  activeLayerId?: string,
): void {
  if (!onionSkin.enabled) return;
  const opacity = clamp(
    Number.isFinite(onionSkin.opacity) ? onionSkin.opacity! : 0.25,
    0,
    0.6,
  );
  if (opacity <= 0.005) return;

  const isDarkSubstrate =
    activeZKind === 'bathymetry' ||
    activeZKind === 'subterranean' ||
    theme.isDark ||
    isUnderworldStreetLayout(scene.streetLayout);

  // Multi-tier city street layout onion skin (ghosted walls, arterial streets, landmarks & aligned vertical links)
  const refStreetLayout = resolveOnionSkinStreetLayout(scene, onionSkin, activeLayerId);
  if (refStreetLayout) {
    renderStreetLayoutOnionSkinToContext(ctx, refStreetLayout, theme, {
      opacity,
      scaleComp,
      isDarkSubstrate,
    });
    return;
  }

  const ghostStroke = isDarkSubstrate ? '#e2e8f0' : '#334155';
  const ghostAccent = isDarkSubstrate ? '#7dd3fc' : '#0284c7';

  ctx.save();
  ctx.globalAlpha = opacity;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const refLayer = onionSkin.referenceLayer;
  if (refLayer && refLayer.kind !== 'surface') {
    // Reference another Z-layer (e.g. 1F floorplan while editing 2F or B1)
    if (refLayer.routes && refLayer.routes.length > 0) {
      ctx.strokeStyle = ghostStroke;
      ctx.lineWidth = Math.max(1.1, 1.8 * scaleComp);
      ctx.setLineDash([6 * scaleComp, 4 * scaleComp]);
      for (const route of refLayer.routes) {
        if (!route.waypoints || route.waypoints.length < 2) continue;
        ctx.beginPath();
        ctx.moveTo(route.waypoints[0][0], route.waypoints[0][1]);
        for (let i = 1; i < route.waypoints.length; i += 1) {
          ctx.lineTo(route.waypoints[i][0], route.waypoints[i][1]);
        }
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }
    if (refLayer.settlements && refLayer.settlements.length > 0) {
      for (const s of refLayer.settlements) {
        ctx.strokeStyle = ghostAccent;
        ctx.lineWidth = 1.4 * scaleComp;
        ctx.beginPath();
        ctx.arc(s.position[0], s.position[1], 5.2 * scaleComp, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    if (refLayer.annotations && refLayer.annotations.length > 0) {
      for (const ann of refLayer.annotations) {
        if (ann.polygon && ann.polygon.length >= 3) {
          ctx.beginPath();
          tracePolygonRing(ctx, ann.polygon);
          ctx.strokeStyle = ghostStroke;
          ctx.lineWidth = 1.3 * scaleComp;
          ctx.stroke();
        } else {
          ctx.strokeStyle = ghostStroke;
          ctx.lineWidth = 1.2 * scaleComp;
          ctx.beginPath();
          ctx.arc(ann.position[0], ann.position[1], 4 * scaleComp, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
    }
    ctx.restore();
    return;
  }

  // Default reference: Surface layer coastlines + trunk routes + settlement anchor rings
  if (scene.landmasses.length > 0) {
    traceLandmassPaths(ctx, scene.landmasses);
    ctx.strokeStyle = ghostStroke;
    ctx.lineWidth = Math.max(1.1, 1.65 * scaleComp);
    ctx.setLineDash([7 * scaleComp, 5 * scaleComp]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  if (scene.routes.length > 0) {
    ctx.strokeStyle = ghostAccent;
    ctx.lineWidth = Math.max(1.0, 1.4 * scaleComp);
    ctx.setLineDash([4 * scaleComp, 5 * scaleComp]);
    for (const route of scene.routes) {
      if (!route.waypoints || route.waypoints.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(route.waypoints[0][0], route.waypoints[0][1]);
      for (let i = 1; i < route.waypoints.length; i += 1) {
        ctx.lineTo(route.waypoints[i][0], route.waypoints[i][1]);
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  if (scene.settlements.length > 0) {
    ctx.font = `600 ${Math.max(9.5, 10.5 * scaleComp)}px ${theme.typography.sansFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const s of scene.settlements) {
      const [sx, sy] = s.position;
      const r = (s.kind === 'capital' ? 6.5 : s.kind === 'city' || s.kind === 'port' || s.kind === 'airport' ? 4.8 : 3.4) * scaleComp;
      ctx.strokeStyle = ghostStroke;
      ctx.lineWidth = 1.3 * scaleComp;
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.stroke();

      if (s.kind === 'capital' || s.kind === 'city' || s.kind === 'port' || s.kind === 'airport') {
        ctx.fillStyle = ghostStroke;
        ctx.fillText(s.name, sx, sy + r + 2.5 * scaleComp);
      }
    }
  }

  ctx.restore();
}

/**
 * Draws crisp vertical portal connectors (stairs, cave mouths, dive sites, sky docks, portals)
 * attached to the active vertical Z-layer.
 */
export function drawVerticalPortals(
  ctx: CanvasRenderingContext2D,
  portals: readonly VerticalPortal[],
  activeZLayerId: string | undefined,
  theme: ThemeTokens,
  scaleComp: number,
): void {
  if (!portals.length) return;
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  for (let i = 0; i < portals.length; i += 1) {
    const portal = portals[i];
    if (
      activeZLayerId &&
      portal.fromZLayerId !== activeZLayerId &&
      portal.toZLayerId !== activeZLayerId
    ) {
      continue;
    }
    const [x, y] = portal.position;
    const r = 6.2 * scaleComp;
    const color =
      portal.kind === 'dive_site'
        ? '#0ea5e9'
        : portal.kind === 'cave_mouth'
          ? '#d97706'
          : portal.kind === 'sky_dock'
            ? '#38bdf8'
            : '#8b5cf6';

    ctx.fillStyle = theme.typography.haloColor;
    ctx.globalAlpha = 0.85;
    ctx.beginPath();
    ctx.arc(x, y, r + 2 * scaleComp, 0, Math.PI * 2);
    ctx.fill();

    ctx.globalAlpha = 1;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6 * scaleComp;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();

    // Vertical double-chevron indicator
    ctx.beginPath();
    ctx.moveTo(x - r * 0.42, y - r * 0.08);
    ctx.lineTo(x, y - r * 0.5);
    ctx.lineTo(x + r * 0.42, y - r * 0.08);
    ctx.moveTo(x - r * 0.42, y + r * 0.14);
    ctx.lineTo(x, y + r * 0.56);
    ctx.lineTo(x + r * 0.42, y + r * 0.14);
    ctx.stroke();
  }

  ctx.restore();
}

export function filterLabelsByVisibility(
  labels: RenderScene['labels'],
  visibility: LayerVisibility,
  hasStreetLayout = false,
): RenderScene['labels'] {
  return labels.filter((lbl) => {
    if (hasStreetLayout) {
      if (
        lbl.layer === 'realms' ||
        lbl.layer === 'provinces' ||
        lbl.layer === 'regions' ||
        lbl.layer === 'settlements' ||
        lbl.style === 'realm' ||
        lbl.style === 'province' ||
        lbl.style === 'region' ||
        lbl.style === 'water'
      ) {
        return false;
      }
    }
    if (lbl.layer === 'realms' && !visibility.realms) return false;
    if (lbl.layer === 'provinces' && visibility.provinces === false) return false;
    if (lbl.layer === 'settlements' && !visibility.settlements) return false;
    if (lbl.layer === 'annotations' && !visibility.annotations) return false;
    return true;
  });
}

/**
 * Converts positioned overworld labels into world-space core text bounding boxes
 * (`[minX, minY, maxX, maxY]`) used to softly fade heavy mountain/volcano/forest
 * relief stamps behind legible Chinese realm, region, province, and settlement names.
 */
export function buildOverworldLabelCoreWorldBoxes(
  labels: readonly PositionedLabel[],
  viewportScale: number,
): BBox[] {
  if (labels.length === 0) return [];
  const safeScale = Math.max(0.25, Number.isFinite(viewportScale) ? viewportScale : 1);
  const boxes: BBox[] = [];
  for (let i = 0; i < labels.length; i += 1) {
    const lbl = labels[i];
    const padPx = lbl.style === 'realm' ? 6 : lbl.style === 'province' || lbl.style === 'region' ? 4.5 : 3.5;
    const halfW = (lbl.estimatedWidth * 0.5 + padPx) / safeScale;
    const halfH = (lbl.estimatedHeight * 0.5 + padPx * 0.75) / safeScale;
    const [wx, wy] = lbl.anchorPosition;
    boxes.push([wx - halfW, wy - halfH, wx + halfW, wy + halfH]);
  }
  return boxes;
}

export function resolveLabelColor(
  label: PositionedLabel,
  theme: ThemeTokens,
): string {
  // Engine-generated realm/province label colors are darkened for light parchment/atlas maps;
  // on dark themes always use crisp luminous theme colors paired with dark halo.
  if (theme.isDark && label.style === 'realm') {
    return theme.typography.realmColor;
  }
  if (theme.isDark && label.style === 'province') {
    return theme.typography.regionColor;
  }
  if (label.color) return label.color;
  switch (label.style) {
    case 'realm':
      return theme.typography.realmColor;
    case 'province':
    case 'region':
      return theme.typography.regionColor;
    case 'water':
      return theme.typography.waterColor;
    default:
      return theme.typography.settlementColor;
  }
}

export function resolveLabelFontFamily(
  label: PositionedLabel,
  theme: ThemeTokens,
): string {
  if (
    label.style === 'realm' ||
    label.style === 'province' ||
    label.style === 'region' ||
    label.style === 'water'
  ) {
    return theme.id === 'modern-atlas'
      ? theme.typography.sansFamily
      : theme.typography.serifFamily;
  }
  if (theme.id === 'parchment-fantasy') {
    return theme.typography.serifFamily;
  }
  return theme.typography.sansFamily;
}

export function drawLabelsOnCanvas(
  ctx: CanvasRenderingContext2D,
  labels: readonly PositionedLabel[],
  theme: ThemeTokens,
  viewportScale: number,
): void {
  const safeScale = Math.max(0.25, viewportScale);

  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  for (const label of labels) {
    const worldFontSize = label.computedFontSize / safeScale;
    const weight =
      label.style === 'realm' || label.style === 'capital'
        ? '700'
        : label.style === 'province' || label.style === 'city'
          ? '600'
          : '500';
    const italic = label.italic || label.style === 'water' ? 'italic ' : '';
    const family = resolveLabelFontFamily(label, theme);
    const text = label.uppercase ? label.text.toUpperCase() : label.text;
    const spacing = getLabelLetterSpacing(label, theme.id) / safeScale;

    ctx.font = `${italic}${weight} ${worldFontSize}px ${family}`;
    const [x, y] = label.anchorPosition;

    const drawTextWithTracking = (mode: 'stroke' | 'fill'): void => {
      if (spacing <= 0.15 || text.length <= 1) {
        if (mode === 'stroke') ctx.strokeText(text, x, y);
        else ctx.fillText(text, x, y);
        return;
      }

      // Manual tracking for crisp spaced cartographic realm titles
      const chars = Array.from(text);
      const widths = chars.map((c) => ctx.measureText(c).width);
      const totalW =
        widths.reduce((acc, w) => acc + w, 0) + spacing * (chars.length - 1);
      let cursor = x - totalW * 0.5;
      ctx.textAlign = 'left';
      for (let i = 0; i < chars.length; i += 1) {
        if (mode === 'stroke') ctx.strokeText(chars[i], cursor, y);
        else ctx.fillText(chars[i], cursor, y);
        cursor += widths[i] + spacing;
      }
      ctx.textAlign = 'center';
    };

    const haloPx = resolveOverworldLabelHaloWidth(label.style, theme.typography.haloWidth);
    ctx.strokeStyle = theme.typography.haloColor;
    // Soft outer wide parchment aura + crisp inner halo for effortless legibility over relief
    ctx.globalAlpha = theme.isDark ? 0.62 : 0.72;
    ctx.lineWidth = (haloPx * 1.42) / safeScale;
    drawTextWithTracking('stroke');

    ctx.globalAlpha = theme.isDark ? 0.96 : 0.98;
    ctx.lineWidth = haloPx / safeScale;
    drawTextWithTracking('stroke');

    ctx.globalAlpha =
      label.style === 'realm'
        ? theme.isDark
          ? 0.96
          : 0.93
        : label.style === 'province'
          ? theme.isDark
            ? 0.92
            : 0.89
          : label.style === 'region'
            ? theme.isDark
              ? 0.94
              : 0.92
            : 0.97;
    ctx.fillStyle = resolveLabelColor(label, theme);
    drawTextWithTracking('fill');
  }

  ctx.restore();
}

export function isSettlementVisibleAtLod(
  settlement: SettlementEntity,
  lodTier: ZoomLodTier,
  isBoosted: boolean,
): boolean {
  if (isBoosted || lodTier === 'detail') return true;
  if (lodTier === 'region') {
    return settlement.kind !== 'village' && settlement.kind !== 'ruin';
  }
  // world tier (`scale < 0.8`): capitals, major cities, and major airport hubs
  return (
    settlement.kind === 'capital' ||
    ((settlement.kind === 'city' || settlement.kind === 'port') && settlement.importance >= 4) ||
    (settlement.kind === 'airport' && settlement.importance >= 3)
  );
}
