/**
 * World Map Studio — Vertical Z-Layers, Multi-Tier City Floors & Onion Skin Hook
 *
 * Extracted cleanly from `useMapStudio.ts` with zero behavioral change.
 */

import { populateSkyLayer } from '../../engine/world/skyIslands';
import { useCallback } from 'react';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  buildRenderScene,
  deepClone,
} from '../../engine';
import type {
  AnnotationEntity,
  CityBlueprintSpec,
  CityStackMode,
  CityTierSpec,
  MapDocumentV1,
  OnionSkinConfig,
  RouteEntity,
  SettlementEntity,
  StreetLayoutScene,
  StreetVerticalLink,
  Vec2,
  VerticalPortal,
  ZLayer,
  ZLayerKind,
} from '../../schema';
import type { StudioCore } from './studioContext';
import {
  buildRegularPolygonRing,
  ensureDocZLayers,
  removeStreetLandmarkByEntityId,
  resolveActiveZLayer,
  resolveSmartOnionSkinTargetId,
  syncStreetLandmarkWithSettlement,
} from './studioHelpers';

export interface UseZLayersDeps {
  hydrateBackdropForDoc: (targetDoc: MapDocumentV1) => void;
  scheduleAutoSave: (docToSave: MapDocumentV1) => void;
}

export function useZLayers(core: StudioCore, deps: UseZLayersDeps) {
  const {
    setDocument,
    setScene,
    setRevision,
    setPolygonDraft,
    setGeoDraft,
    setTimelinePlaying,
    setActiveToolState,
    setRouteDraft,
    setSelection,
    docRef,
    sceneRef,
    revisionRef,
    undoManagerRef,
    hasUserActedRef,
    showToast,
    syncUndoFlags,
  } = core;
  const { hydrateBackdropForDoc, scheduleAutoSave } = deps;

  const enableZLayer = useCallback(
    (kind: ZLayerKind, label?: string) => {
      hasUserActedRef.current = true;
      const nextDoc = deepClone(docRef.current);
      const layers = ensureDocZLayers(nextDoc);
      let targetLayer: ZLayer | undefined;

      if (kind === 'floor') {
        const floorLabel = label?.trim() || `${layers.length + 1}F`;
        const isBasement = /^B\d+/i.test(floorLabel);
        const minZ = layers.reduce((m, l) => Math.min(m, l.zIndex), 0);
        const maxZ = layers.reduce((m, l) => Math.max(m, l.zIndex), 0);
        const zIndex = isBasement ? minZ - 1 : maxZ + 1;
        const id = `floor-${floorLabel.toLowerCase().replace(/[^a-z0-9]/g, '')}-${Date.now().toString(36).slice(-3)}`;
        targetLayer = {
          id,
          kind: 'floor',
          zIndex,
          label: floorLabel,
          enabled: true,
          annotations: [],
          settlements: [],
          routes: [],
        };
        layers.push(targetLayer);
      } else {
        targetLayer = layers.find((l) => l.kind === kind);
        if (targetLayer) {
          targetLayer.enabled = true;
        } else {
          const defaultMeta: Record<
            Exclude<ZLayerKind, 'floor'>,
            { id: string; zIndex: number; label: string }
          > = {
            sky: { id: 'sky', zIndex: 1, label: '空岛层' },
            surface: { id: 'surface', zIndex: 0, label: '地表' },
            bathymetry: { id: 'bathymetry', zIndex: -1, label: '海深/海床' },
            subterranean: { id: 'subterranean', zIndex: -2, label: '地下层' },
          };
          const meta = defaultMeta[kind];
          targetLayer = {
            id: meta.id,
            kind,
            zIndex: meta.zIndex,
            label: label?.trim() || meta.label,
            enabled: true,
            annotations: [],
            settlements: [],
            routes: [],
          };
          layers.push(targetLayer);
        }
      }

      if(kind==='sky') populateSkyLayer(nextDoc,targetLayer);
      nextDoc.zLayers = layers;
      nextDoc.view = {
        ...nextDoc.view,
        activeZLayerId: targetLayer.id,
      };
      nextDoc.meta.updatedAt = new Date().toISOString();

      const nextScene = buildRenderScene(nextDoc);
      docRef.current = nextDoc;
      sceneRef.current = nextScene;
      revisionRef.current += 1;
      undoManagerRef.current.push(nextDoc);
      syncUndoFlags();
      setDocument(nextDoc);
      setScene(nextScene);
      setRevision(revisionRef.current);
      setSelection(null);
      setRouteDraft(null);
      if (targetLayer.kind !== 'surface') {
        setActiveToolState((prev) =>
          prev === 'terrain' || prev === 'realm' ? 'select' : prev,
        );
        setPolygonDraft([]);
        setGeoDraft([]);
      }
      hydrateBackdropForDoc(nextDoc);
      scheduleAutoSave(nextDoc);
      const displayLayerName = targetLayer.label.endsWith('层')
        ? targetLayer.label
        : `${targetLayer.label}层`;
      showToast(`已开启并切换至「${displayLayerName}」`, 'success');
    },
    [
      docRef,
      hasUserActedRef,
      hydrateBackdropForDoc,
      revisionRef,
      sceneRef,
      scheduleAutoSave,
      setActiveToolState,
      setDocument,
      setGeoDraft,
      setPolygonDraft,
      setRevision,
      setRouteDraft,
      setScene,
      setSelection,
      showToast,
      syncUndoFlags,
      undoManagerRef,
    ],
  );

  const setActiveZLayer = useCallback(
    (layerId: string) => {
      const curDoc = docRef.current;
      const layers = ensureDocZLayers(curDoc);
      const target = layers.find((l) => l.id === layerId);
      if (!target) return;
      if ((curDoc.view.activeZLayerId ?? 'surface') === layerId) return;

      hasUserActedRef.current = true;
      const updatedLayers = layers.map((l) =>
        l.id === layerId ? { ...l, enabled: true } : l,
      );
      const nextOnion = curDoc.view.onionSkin
        ? {
            ...curDoc.view.onionSkin,
            targetZLayerId:
              target.kind === 'floor'
                ? resolveSmartOnionSkinTargetId(updatedLayers, target)
                : 'surface',
          }
        : undefined;

      const nextDoc: MapDocumentV1 = {
        ...curDoc,
        zLayers: updatedLayers,
        view: {
          ...curDoc.view,
          activeZLayerId: layerId,
          ...(nextOnion ? { onionSkin: nextOnion } : {}),
        },
      };
      const nextScene = buildRenderScene(nextDoc);
      docRef.current = nextDoc;
      sceneRef.current = nextScene;
      setDocument(nextDoc);
      setScene(nextScene);
      setSelection(null);
      setRouteDraft(null);
      if (target.kind !== 'surface') {
        setActiveToolState((prev) => {
          if (prev === 'terrain' || prev === 'realm') {
            showToast(
              `已切至「${target.label}」，地形与疆域画笔仅在地表层可用，已自动切回选择工具`,
              'info',
            );
            return 'select';
          }
          return prev;
        });
        setPolygonDraft([]);
        setGeoDraft([]);
      }
      hydrateBackdropForDoc(nextDoc);
      scheduleAutoSave(nextDoc);
    },
    [
      docRef,
      hasUserActedRef,
      hydrateBackdropForDoc,
      sceneRef,
      scheduleAutoSave,
      setActiveToolState,
      setDocument,
      setGeoDraft,
      setPolygonDraft,
      setRouteDraft,
      setScene,
      setSelection,
      showToast,
    ],
  );

  const toggleOnionSkin = useCallback(() => {
    hasUserActedRef.current = true;
    const curDoc = docRef.current;
    const layers = ensureDocZLayers(curDoc);
    const activeLayer = resolveActiveZLayer(curDoc);
    const cur = curDoc.view.onionSkin;
    const isFloor = activeLayer.kind === 'floor';
    const nextEnabled = !(cur?.enabled ?? false);
    const smartTarget = isFloor
      ? resolveSmartOnionSkinTargetId(layers, activeLayer)
      : (cur?.targetZLayerId ?? 'surface');
    const defaultOpacity = isFloor ? 0.3 : 0.25;
    const nextOnion: OnionSkinConfig = {
      enabled: nextEnabled,
      targetZLayerId: smartTarget,
      opacity: Math.max(0, Math.min(0.6, cur?.opacity ?? defaultOpacity)),
    };
    const nextDoc: MapDocumentV1 = {
      ...curDoc,
      view: {
        ...curDoc.view,
        onionSkin: nextOnion,
      },
    };
    docRef.current = nextDoc;
    setDocument(nextDoc);
    scheduleAutoSave(nextDoc);
  }, [docRef, hasUserActedRef, scheduleAutoSave, setDocument]);

  const setOnionSkinOpacity = useCallback(
    (opacity: number) => {
      hasUserActedRef.current = true;
      const curDoc = docRef.current;
      const layers = ensureDocZLayers(curDoc);
      const activeLayer = resolveActiveZLayer(curDoc);
      const isFloor = activeLayer.kind === 'floor';
      const defaultOpacity = isFloor ? 0.3 : 0.25;
      const clamped = Math.max(
        0,
        Math.min(0.6, Number.isFinite(opacity) ? opacity : defaultOpacity),
      );
      const cur = curDoc.view.onionSkin;
      const smartTarget = isFloor
        ? resolveSmartOnionSkinTargetId(layers, activeLayer)
        : (cur?.targetZLayerId ?? 'surface');
      const nextOnion: OnionSkinConfig = {
        enabled: cur?.enabled ?? true,
        targetZLayerId: smartTarget,
        opacity: clamped,
      };
      const nextDoc: MapDocumentV1 = {
        ...curDoc,
        view: {
          ...curDoc.view,
          onionSkin: nextOnion,
        },
      };
      docRef.current = nextDoc;
      setDocument(nextDoc);
      scheduleAutoSave(nextDoc);
    },
    [docRef, hasUserActedRef, scheduleAutoSave, setDocument],
  );

  const mutateActiveZLayer = useCallback(
    (updater: (layer: ZLayer, doc: MapDocumentV1) => void) => {
      hasUserActedRef.current = true;
      const nextDoc = deepClone(docRef.current);
      const layers = ensureDocZLayers(nextDoc);
      const activeId = nextDoc.view.activeZLayerId ?? 'surface';
      const target = layers.find((l) => l.id === activeId);
      if (!target) return;
      updater(target, nextDoc);
      nextDoc.zLayers = layers;
      nextDoc.meta.updatedAt = new Date().toISOString();

      const nextScene = buildRenderScene(nextDoc);
      docRef.current = nextDoc;
      sceneRef.current = nextScene;
      revisionRef.current += 1;
      undoManagerRef.current.push(nextDoc);
      syncUndoFlags();
      setDocument(nextDoc);
      setScene(nextScene);
      setRevision(revisionRef.current);
      scheduleAutoSave(nextDoc);
    },
    [
      docRef,
      hasUserActedRef,
      revisionRef,
      sceneRef,
      scheduleAutoSave,
      setDocument,
      setRevision,
      setScene,
      syncUndoFlags,
      undoManagerRef,
    ],
  );

  const upsertActiveZLayerAnnotation = useCallback(
    (annotation: Omit<AnnotationEntity, 'id'> & { id?: string }): string | null => {
      const id =
        annotation.id?.trim() ||
        `zann_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      mutateActiveZLayer((layer) => {
        const list = layer.annotations ? [...layer.annotations] : [];
        const full: AnnotationEntity = { ...annotation, id };
        const idx = list.findIndex((a) => a.id === id);
        if (idx >= 0) list[idx] = full;
        else list.push(full);
        layer.annotations = list;
      });
      return id;
    },
    [mutateActiveZLayer],
  );

  const removeActiveZLayerAnnotation = useCallback(
    (id: string) => {
      mutateActiveZLayer((layer) => {
        layer.annotations = (layer.annotations ?? []).filter((a) => a.id !== id);
      });
    },
    [mutateActiveZLayer],
  );

  const upsertActiveZLayerSettlement = useCallback(
    (settlement: Omit<SettlementEntity, 'id'> & { id?: string }): string | null => {
      const id =
        settlement.id?.trim() ||
        `zstl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      mutateActiveZLayer((layer, nextDoc) => {
        const list = layer.settlements ? [...layer.settlements] : [];
        const full: SettlementEntity = { ...settlement, id };
        const idx = list.findIndex((s) => s.id === id);
        if (idx >= 0) list[idx] = full;
        else list.push(full);
        layer.settlements = list;
        syncStreetLandmarkWithSettlement(nextDoc, layer.id, full);
      });
      return id;
    },
    [mutateActiveZLayer],
  );

  const removeActiveZLayerSettlement = useCallback(
    (id: string) => {
      mutateActiveZLayer((layer, nextDoc) => {
        layer.settlements = (layer.settlements ?? []).filter((s) => s.id !== id);
        removeStreetLandmarkByEntityId(nextDoc, layer.id, id);
      });
    },
    [mutateActiveZLayer],
  );

  const addCustomCityFloor = useCallback(
    (label?: string, options?: { underground?: boolean }): string | null => {
      hasUserActedRef.current = true;
      setTimelinePlaying(false);

      const nextDoc = deepClone(docRef.current);
      const layers = ensureDocZLayers(nextDoc);
      const rawLabel = label?.trim() ?? '';
      const isBasement = options?.underground === true || /^B\d+/i.test(rawLabel);

      const existingFloors = layers.filter((l) => l.kind === 'floor');
      const hasZeroFloor = existingFloors.some((l) => l.zIndex === 0);
      const isStreetCity = Boolean(
        nextDoc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] ||
          nextDoc.extensions[STREET_LAYOUT_EXTENSION_KEY] ||
          nextDoc.extensions[CITY_BLUEPRINT_EXTENSION_KEY],
      );

      if (isStreetCity && existingFloors.length === 0) {
        const existingPrimary = nextDoc.extensions[STREET_LAYOUT_EXTENSION_KEY] as
          | unknown
          | undefined as StreetLayoutScene | undefined;
        const mainFloor: ZLayer = {
          id: 'floor-1f',
          kind: 'floor',
          zIndex: 0,
          label: '一层·主城 (1F)',
          enabled: true,
          annotations: deepClone(nextDoc.layers.annotations),
          settlements: deepClone(nextDoc.layers.settlements),
          routes: deepClone(nextDoc.layers.routes),
        };
        nextDoc.zLayers = [mainFloor];
        if (existingPrimary) {
          const mapByLayer: Record<string, StreetLayoutScene> = {
            'floor-1f': {
              ...deepClone(existingPrimary),
              tierMeta: existingPrimary.tierMeta ?? {
                layerId: 'floor-1f',
                zIndex: 0,
                label: mainFloor.label,
                shortCode: '1F',
                stackMode: 'tiered_citadel',
                radiusRatio: 1,
                role: 'outer',
              },
            },
          };
          nextDoc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] = mapByLayer;
          if (!nextDoc.extensionsUsed.includes(STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY)) {
            nextDoc.extensionsUsed = [
              ...nextDoc.extensionsUsed,
              STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
            ].sort((a, b) => a.localeCompare(b));
          }
        }
      }

      const workingLayers = ensureDocZLayers(nextDoc);
      const floorOnly = workingLayers.filter((l) => l.kind === 'floor');
      const minZ = floorOnly.reduce((m, l) => Math.min(m, l.zIndex), 0);
      const maxZ = floorOnly.reduce(
        (m, l) => Math.max(m, l.zIndex),
        hasZeroFloor || isStreetCity ? 0 : 1,
      );

      const newZIndex = isBasement ? (minZ < 0 ? minZ - 1 : -1) : maxZ + 1;
      const aboveCount = floorOnly.filter((l) => l.zIndex >= 0).length;
      const defaultShortCode = isBasement
        ? `B${Math.abs(newZIndex)}`
        : `${hasZeroFloor || isStreetCity ? aboveCount + 1 : Math.max(2, newZIndex)}F`;
      const floorLabel =
        rawLabel ||
        (isBasement
          ? `地下${Math.abs(newZIndex)}层·暗区 (${defaultShortCode})`
          : `第${hasZeroFloor || isStreetCity ? aboveCount + 1 : newZIndex}层 (${defaultShortCode})`);

      const baseId = `floor-${defaultShortCode.toLowerCase()}`;
      let newLayerId = baseId;
      let suffix = 2;
      while (workingLayers.some((l) => l.id === newLayerId)) {
        newLayerId = `${baseId}-${suffix}`;
        suffix += 1;
      }

      const newLayer: ZLayer = {
        id: newLayerId,
        kind: 'floor',
        zIndex: newZIndex,
        label: floorLabel,
        enabled: true,
        annotations: [],
        settlements: [],
        routes: [],
      };
      workingLayers.push(newLayer);
      nextDoc.zLayers = workingLayers;

      const layoutsByLayer = nextDoc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] as
        | Record<string, StreetLayoutScene>
        | undefined;
      if (isStreetCity && layoutsByLayer) {
        const adjacentLayer = isBasement
          ? [...floorOnly]
              .filter((l) => l.zIndex > newZIndex)
              .sort((a, b) => a.zIndex - b.zIndex)[0]
          : [...floorOnly]
              .filter((l) => l.zIndex < newZIndex)
              .sort((a, b) => b.zIndex - a.zIndex)[0];
        const adjLayout = adjacentLayer ? layoutsByLayer[adjacentLayer.id] : undefined;

        const w = nextDoc.coordinateSystem.width;
        const h = nextDoc.coordinateSystem.height;
        const cx = w * 0.5;
        const cy = h * 0.5;
        const stackMode: CityStackMode =
          adjLayout?.tierMeta?.stackMode ?? 'tiered_citadel';
        const prevRadiusRatio = adjLayout?.tierMeta?.radiusRatio ?? 0.85;
        const radiusRatio = isBasement
          ? 0.84
          : stackMode === 'stacked_decks'
            ? 0.96
            : Math.max(0.36, Math.round(prevRadiusRatio * 0.82 * 100) / 100);
        const rx = w * 0.39 * radiusRatio;
        const ry = h * 0.39 * radiusRatio;
        const terraceOuterRing = buildRegularPolygonRing(cx, cy, rx, ry, 28);
        const lowerTierShadowRing = !isBasement
          ? deepClone(
              adjLayout?.tierMeta?.terraceOuterRing ??
                adjLayout?.wall?.outerRing ??
                buildRegularPolygonRing(
                  cx,
                  cy,
                  w * 0.39 * prevRadiusRatio,
                  h * 0.39 * prevRadiusRatio,
                  28,
                ),
            )
          : undefined;

        const linkPositions: Vec2[] = [
          [Math.round(cx * 10) / 10, Math.round((cy + ry * 0.34) * 10) / 10],
          [Math.round((cx - rx * 0.28) * 10) / 10, Math.round((cy - ry * 0.22) * 10) / 10],
        ];
        const linkKind = isBasement
          ? 'stairway'
          : stackMode === 'stacked_decks'
            ? 'elevator'
            : 'stairway';
        const portalKind = linkKind === 'elevator' ? 'elevator' : 'stairs';
        const adjShort =
          adjLayout?.tierMeta?.shortCode ?? adjacentLayer?.label.slice(0, 3) ?? '1F';

        const newFloorLinks: StreetVerticalLink[] = [];
        if (adjacentLayer && adjLayout) {
          if (!Array.isArray(adjLayout.verticalLinks)) {
            adjLayout.verticalLinks = [];
          }
          const existingPortals: VerticalPortal[] = Array.isArray(nextDoc.verticalPortals)
            ? [...nextDoc.verticalPortals]
            : [];

          linkPositions.forEach((pos, idx) => {
            const linkId = `vlink_${newLayerId}_${idx + 1}`;
            const labelOnNew = isBasement ? `▲ 往${adjShort}` : `▼ 往${adjShort}`;
            const labelOnAdj = isBasement
              ? `▼ 往${defaultShortCode}`
              : `▲ 往${defaultShortCode}`;
            newFloorLinks.push({
              id: `${linkId}_to_adj`,
              kind: linkKind,
              label: labelOnNew,
              position: pos,
              fromLayerId: newLayerId,
              toLayerId: adjacentLayer.id,
              direction: isBasement ? 'up' : 'down',
            });
            adjLayout.verticalLinks!.push({
              id: `${linkId}_to_new`,
              kind: linkKind,
              label: labelOnAdj,
              position: pos,
              fromLayerId: adjacentLayer.id,
              toLayerId: newLayerId,
              direction: isBasement ? 'down' : 'up',
            });
            existingPortals.push({
              id: `portal_${linkId}`,
              label: `${defaultShortCode} ↔ ${adjShort}`,
              fromZLayerId: adjacentLayer.id,
              toZLayerId: newLayerId,
              position: pos,
              kind: portalKind,
            });
          });
          nextDoc.verticalPortals = existingPortals;
        }

        const deckLayout: StreetLayoutScene = {
          settlementKind: adjLayout?.settlementKind ?? 'city',
          style: adjLayout?.style ?? 'walled_city',
          groundTint: isBasement ? '#222631' : adjLayout?.groundTint,
          waterFeatures: [],
          streets: [
            {
              id: `st_${newLayerId}_ns`,
              kind: 'arterial',
              points: [
                [cx, Math.round((cy - ry * 0.78) * 10) / 10],
                [cx, Math.round((cy + ry * 0.78) * 10) / 10],
              ],
              width: 8,
            },
            {
              id: `st_${newLayerId}_ew`,
              kind: 'street',
              points: [
                [Math.round((cx - rx * 0.78) * 10) / 10, cy],
                [Math.round((cx + rx * 0.78) * 10) / 10, cy],
              ],
              width: 6,
            },
          ],
          blocks: [],
          tierMeta: {
            layerId: newLayerId,
            zIndex: newZIndex,
            label: floorLabel,
            shortCode: defaultShortCode,
            stackMode,
            radiusRatio,
            terraceOuterRing,
            lowerTierShadowRing,
            role: isBasement
              ? 'underworld'
              : stackMode === 'stacked_decks'
                ? 'deck'
                : 'citadel',
          },
          landmarks: [],
          verticalLinks: newFloorLinks,
        };

        layoutsByLayer[newLayerId] = deckLayout;
        nextDoc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] = layoutsByLayer;

        const existingBp = nextDoc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] as
          | unknown
          | undefined as CityBlueprintSpec | undefined;
        if (existingBp && Array.isArray(existingBp.tiers)) {
          const newTierSpec: CityTierSpec = {
            id: newLayerId,
            zIndex: newZIndex,
            label: floorLabel,
            shortCode: defaultShortCode,
            role: isBasement
              ? 'underworld'
              : stackMode === 'stacked_decks'
                ? 'deck'
                : 'citadel',
            radiusRatio,
          };
          nextDoc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] = {
            ...existingBp,
            stackMode:
              existingBp.stackMode === 'single' ? 'tiered_citadel' : existingBp.stackMode,
            tiers: [...existingBp.tiers, newTierSpec].sort((a, b) => a.zIndex - b.zIndex),
          };
        }
      }

      const nextOnion = nextDoc.view.onionSkin
        ? {
            ...nextDoc.view.onionSkin,
            targetZLayerId: resolveSmartOnionSkinTargetId(workingLayers, newLayer),
          }
        : undefined;
      nextDoc.view = {
        ...nextDoc.view,
        activeZLayerId: newLayerId,
        ...(nextOnion ? { onionSkin: nextOnion } : {}),
      };
      nextDoc.meta.updatedAt = new Date().toISOString();

      const nextScene = buildRenderScene(nextDoc);
      docRef.current = nextDoc;
      sceneRef.current = nextScene;
      revisionRef.current += 1;
      undoManagerRef.current.push(nextDoc);
      syncUndoFlags();
      setDocument(nextDoc);
      setScene(nextScene);
      setRevision(revisionRef.current);
      setSelection(null);
      setRouteDraft(null);
      hydrateBackdropForDoc(nextDoc);
      scheduleAutoSave(nextDoc);

      showToast(
        `已新增楼层「${floorLabel}」并附带对齐垂直通道（可按 Ctrl+Z 撤销）`,
        'success',
      );
      return newLayerId;
    },
    [
      docRef,
      hasUserActedRef,
      hydrateBackdropForDoc,
      revisionRef,
      sceneRef,
      scheduleAutoSave,
      setDocument,
      setRevision,
      setRouteDraft,
      setScene,
      setSelection,
      setTimelinePlaying,
      showToast,
      syncUndoFlags,
      undoManagerRef,
    ],
  );

  const upsertActiveZLayerRoute = useCallback(
    (route: Omit<RouteEntity, 'id'> & { id?: string }): string | null => {
      const id =
        route.id?.trim() ||
        `zrte_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      mutateActiveZLayer((layer) => {
        const list = layer.routes ? [...layer.routes] : [];
        const full: RouteEntity = { ...route, id };
        const idx = list.findIndex((r) => r.id === id);
        if (idx >= 0) list[idx] = full;
        else list.push(full);
        layer.routes = list;
      });
      return id;
    },
    [mutateActiveZLayer],
  );

  const removeActiveZLayerRoute = useCallback(
    (id: string) => {
      mutateActiveZLayer((layer) => {
        layer.routes = (layer.routes ?? []).filter((r) => r.id !== id);
      });
    },
    [mutateActiveZLayer],
  );

  return {
    enableZLayer,
    setActiveZLayer,
    toggleOnionSkin,
    setOnionSkinOpacity,
    mutateActiveZLayer,
    upsertActiveZLayerAnnotation,
    removeActiveZLayerAnnotation,
    upsertActiveZLayerSettlement,
    removeActiveZLayerSettlement,
    addCustomCityFloor,
    upsertActiveZLayerRoute,
    removeActiveZLayerRoute,
  };
}
