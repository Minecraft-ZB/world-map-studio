/**
 * World Map Studio — Thin `bridge:*` PostMessage Forwarding Adapter
 * (`src/integration/bridgeTransport.ts`)
 *
 * Pure TypeScript, zero React dependencies.
 * Optionally bridges a `WorldMapController` across iframe/window boundaries
 * using strict origin allowlisting (never wildcard `*`), without altering the
 * existing 16 `world-map-studio/v1` protocol commands.
 */

import {
  BRIDGE_SCHEMA_VERSION,
  validateSnapshotAtTick,
  type MapActivityPin,
  type MapBindingTable,
  type MapEditorProposal,
  type MapFactionInfo,
  type RouteDelta,
  type SetTimeCursorOptions,
  type WorldMapCallbacks,
  type WorldMapController,
  type WorldMapFocusTarget,
  type WorldMapLayerMask,
  type WorldMapLocationQuery,
} from '../bridge';
import { sanitizeUnsafeObject } from '../schema';
import type { MessageEventLike, MessagePortTarget, WindowLike } from './hostBridge';
import { isOriginAllowed, parseAllowedOrigins } from './protocol';
import { normalizeOrigin } from './urlMode';

export const BRIDGE_TRANSPORT_PROTOCOL = 'world-map-bridge/v1' as const;

export type BridgeCommandType =
  | 'bridge:setSnapshot'
  | 'bridge:setTimeCursor'
  | 'bridge:focusTarget'
  | 'bridge:setHighlightEntities'
  | 'bridge:setTheme'
  | 'bridge:setLayerVisibility'
  | 'bridge:setActiveWorld'
  | 'bridge:setBindings'
  | 'bridge:describeLocationAtTick';

export type BridgeEventType =
  | 'bridge:ready'
  | 'bridge:timeCursorChange'
  | 'bridge:selectPin'
  | 'bridge:selectOrg'
  | 'bridge:selectRegion'
  | 'bridge:selectRoute'
  | 'bridge:proposeDelta';

export interface BridgeCommandEnvelope {
  protocol: typeof BRIDGE_TRANSPORT_PROTOCOL;
  kind: 'command';
  id: string;
  type: BridgeCommandType;
  payload: Record<string, unknown>;
}

export interface BridgeResponseEnvelope {
  protocol: typeof BRIDGE_TRANSPORT_PROTOCOL;
  kind: 'response';
  replyTo: string;
  type: BridgeCommandType;
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

export interface BridgeEventEnvelope {
  protocol: typeof BRIDGE_TRANSPORT_PROTOCOL;
  kind: 'event';
  type: BridgeEventType;
  payload: unknown;
}

export interface CreateBridgeTransportOptions {
  controller: WorldMapController;
  allowedOrigins?: readonly string[];
  allowedOriginsEnv?: string;
  parentOrigin?: string;
  targetWindow?: WindowLike;
  parentWindow?: MessagePortTarget | null;
  currentOrigin?: string;
}

export interface BridgePostMessageTransport {
  /** Returns `WorldMapCallbacks` wired to emit `bridge:*` events to the verified host origin. */
  createForwardingCallbacks(local?: WorldMapCallbacks): WorldMapCallbacks;
  /** Emits a `bridge:*` event directly to the verified host origin. */
  emit(type: BridgeEventType, payload: unknown): boolean;
  /** Returns the currently locked host origin or `null`. */
  getLockedOrigin(): string | null;
  /** Removes message listener and stops forwarding. */
  destroy(): void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isFiniteCoordTuple(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'number' &&
    Number.isFinite(value[0]) &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[1])
  );
}

const FOCUS_TARGET_STRING_KEYS = [
  'placeId',
  'regionId',
  'orgId',
  'entityId',
  'routeId',
  'pinId',
  'worldKey',
] as const;

const LAYER_MASK_KEYS = new Set<keyof WorldMapLayerMask>([
  'terrain',
  'terrainMutations',
  'territories',
  'routes',
  'places',
  'pins',
  'labels',
  'grid',
  'decorations',
]);

function isBridgeCommandEnvelope(value: unknown): value is BridgeCommandEnvelope {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.protocol === BRIDGE_TRANSPORT_PROTOCOL &&
    rec.kind === 'command' &&
    typeof rec.id === 'string' &&
    typeof rec.type === 'string' &&
    rec.type.startsWith('bridge:') &&
    rec.payload !== null &&
    typeof rec.payload === 'object'
  );
}

/**
 * Creates a strict-origin postMessage adapter that forwards `bridge:*` commands
 * onto a `WorldMapController` and relays controller callbacks back to the host.
 */
export function createBridgePostMessageTransport(
  options: CreateBridgeTransportOptions,
): BridgePostMessageTransport {
  const targetWindow: WindowLike | undefined =
    options.targetWindow ??
    (typeof window !== 'undefined' ? (window as unknown as WindowLike) : undefined);
  const currentOrigin = options.currentOrigin ?? targetWindow?.location?.origin;
  const parentWindow: MessagePortTarget | null =
    options.parentWindow !== undefined
      ? options.parentWindow
      : targetWindow?.parent && (targetWindow.parent as unknown) !== (targetWindow as unknown)
        ? targetWindow.parent
        : null;

  const allowedOrigins = options.allowedOrigins
    ? options.allowedOrigins
        .map((o) => normalizeOrigin(o))
        .filter((o): o is string => o !== null)
    : parseAllowedOrigins(options.allowedOriginsEnv, currentOrigin);

  let lockedOrigin: string | null = null;
  let disposed = false;

  const safePost = (msg: unknown, origin: string): boolean => {
    if (disposed || !parentWindow) return false;
    const clean = normalizeOrigin(origin);
    if (!clean) return false;
    parentWindow.postMessage(msg, clean);
    return true;
  };

  if (options.parentOrigin && isOriginAllowed(options.parentOrigin, allowedOrigins)) {
    lockedOrigin = normalizeOrigin(options.parentOrigin);
    if (lockedOrigin) {
      safePost(
        {
          protocol: BRIDGE_TRANSPORT_PROTOCOL,
          kind: 'event',
          type: 'bridge:ready',
          payload: { schemaVersion: BRIDGE_SCHEMA_VERSION },
        } satisfies BridgeEventEnvelope,
        lockedOrigin,
      );
    }
  }

  const reply = (
    replyTo: string,
    type: BridgeCommandType,
    origin: string,
    ok: boolean,
    dataOrError: unknown,
  ): void => {
    const env: BridgeResponseEnvelope = ok
      ? { protocol: BRIDGE_TRANSPORT_PROTOCOL, kind: 'response', replyTo, type, ok: true, data: dataOrError }
      : {
          protocol: BRIDGE_TRANSPORT_PROTOCOL,
          kind: 'response',
          replyTo,
          type,
          ok: false,
          error: dataOrError as { code: string; message: string },
        };
    safePost(env, origin);
  };

  const onMessage = (event: MessageEventLike): void => {
    if (disposed || !parentWindow || event.source !== parentWindow) return;
    const origin = normalizeOrigin(event.origin);
    if (!origin) return;
    if (lockedOrigin !== null) {
      if (origin !== lockedOrigin) return;
    } else if (!isOriginAllowed(origin, allowedOrigins)) {
      return;
    }
    if (!isBridgeCommandEnvelope(event.data)) return;

    if (lockedOrigin === null) {
      lockedOrigin = origin;
    }

    const { id, type } = event.data;
    const sanitized = sanitizeUnsafeObject(event.data.payload);
    if (!isPlainObject(sanitized.value)) {
      reply(id, type, origin, false, {
        code: 'INVALID_PAYLOAD',
        message: 'Bridge command payload must be a plain object.',
      });
      return;
    }
    const payload = sanitized.value;
    const ctrl = options.controller;

    try {
      switch (type) {
        case 'bridge:setSnapshot': {
          const check = validateSnapshotAtTick(payload.snapshot);
          if (!check.ok) {
            reply(id, type, origin, false, {
              code: 'INVALID_SNAPSHOT',
              message: check.errors[0]?.message ?? 'Invalid snapshot payload.',
            });
            return;
          }
          ctrl.setSnapshot(check.value);
          reply(id, type, origin, true, { ok: true });
          return;
        }
        case 'bridge:setTimeCursor': {
          const tick = payload.tick;
          if (typeof tick !== 'number' || !Number.isFinite(tick)) {
            reply(id, type, origin, false, { code: 'INVALID_TICK', message: 'tick must be a finite number.' });
            return;
          }
          let opts: SetTimeCursorOptions | undefined;
          if (payload.opts !== undefined) {
            if (!isPlainObject(payload.opts)) {
              reply(id, type, origin, false, {
                code: 'INVALID_PAYLOAD',
                message: 'opts must be a plain object when provided.',
              });
              return;
            }
            if (
              (payload.opts.silent !== undefined && typeof payload.opts.silent !== 'boolean') ||
              (payload.opts.animate !== undefined && typeof payload.opts.animate !== 'boolean')
            ) {
              reply(id, type, origin, false, {
                code: 'INVALID_PAYLOAD',
                message: 'opts.silent and opts.animate must be booleans when provided.',
              });
              return;
            }
            opts = {};
            if (payload.opts.silent !== undefined) opts.silent = payload.opts.silent;
            if (payload.opts.animate !== undefined) opts.animate = payload.opts.animate;
          }
          ctrl.setTimeCursor(tick, opts);
          reply(id, type, origin, true, { tick });
          return;
        }
        case 'bridge:focusTarget': {
          const rawTarget = payload.target !== undefined ? payload.target : payload;
          if (!isPlainObject(rawTarget)) {
            reply(id, type, origin, false, {
              code: 'INVALID_PAYLOAD',
              message: 'focusTarget payload must be a plain object.',
            });
            return;
          }
          const cleanTarget: WorldMapFocusTarget = {};
          for (const key of FOCUS_TARGET_STRING_KEYS) {
            if (rawTarget[key] !== undefined) {
              if (typeof rawTarget[key] !== 'string' || rawTarget[key].trim().length === 0) {
                reply(id, type, origin, false, {
                  code: 'INVALID_PAYLOAD',
                  message: `focusTarget.${key} must be a non-empty string.`,
                });
                return;
              }
              cleanTarget[key] = rawTarget[key];
            }
          }
          ctrl.focusTarget(cleanTarget);
          reply(id, type, origin, true, { ok: true });
          return;
        }
        case 'bridge:setHighlightEntities': {
          if (
            !Array.isArray(payload.entityIds) ||
            !payload.entityIds.every((x): x is string => typeof x === 'string')
          ) {
            reply(id, type, origin, false, {
              code: 'INVALID_PAYLOAD',
              message: 'entityIds must be an array of strings.',
            });
            return;
          }
          const ids = [...payload.entityIds];
          ctrl.setHighlightEntities(ids);
          reply(id, type, origin, true, { count: ids.length });
          return;
        }
        case 'bridge:setTheme': {
          if (payload.theme !== 'dark' && payload.theme !== 'light') {
            reply(id, type, origin, false, { code: 'INVALID_THEME', message: 'theme must be dark or light.' });
            return;
          }
          ctrl.setTheme(payload.theme);
          reply(id, type, origin, true, { theme: payload.theme });
          return;
        }
        case 'bridge:setLayerVisibility': {
          if (!isPlainObject(payload.mask)) {
            reply(id, type, origin, false, {
              code: 'INVALID_PAYLOAD',
              message: 'mask must be a plain object of boolean layer flags.',
            });
            return;
          }
          const cleanMask: Partial<WorldMapLayerMask> = {};
          for (const [k, v] of Object.entries(payload.mask)) {
            if (typeof v !== 'boolean') {
              reply(id, type, origin, false, {
                code: 'INVALID_PAYLOAD',
                message: `mask.${k} must be a boolean.`,
              });
              return;
            }
            if (LAYER_MASK_KEYS.has(k as keyof WorldMapLayerMask)) {
              cleanMask[k as keyof WorldMapLayerMask] = v;
            }
          }
          ctrl.setLayerVisibility(cleanMask);
          reply(id, type, origin, true, { ok: true });
          return;
        }
        case 'bridge:setActiveWorld': {
          if (typeof payload.worldKey !== 'string' || payload.worldKey.trim().length === 0) {
            reply(id, type, origin, false, {
              code: 'INVALID_PAYLOAD',
              message: 'worldKey must be a non-empty string.',
            });
            return;
          }
          ctrl.setActiveWorld?.(payload.worldKey);
          reply(id, type, origin, true, { ok: true });
          return;
        }
        case 'bridge:setBindings': {
          if (!isPlainObject(payload.bindings)) {
            reply(id, type, origin, false, {
              code: 'INVALID_PAYLOAD',
              message: 'bindings must be a plain object.',
            });
            return;
          }
          const rawBindings = payload.bindings;
          if (
            (rawBindings.placeBindings !== undefined && !isPlainObject(rawBindings.placeBindings)) ||
            (rawBindings.orgBindings !== undefined && !isPlainObject(rawBindings.orgBindings))
          ) {
            reply(id, type, origin, false, {
              code: 'INVALID_PAYLOAD',
              message: 'bindings.placeBindings and bindings.orgBindings must be plain objects.',
            });
            return;
          }
          const cleanBindings: MapBindingTable = {
            placeBindings: (rawBindings.placeBindings ?? {}) as MapBindingTable['placeBindings'],
            orgBindings: (rawBindings.orgBindings ?? {}) as MapBindingTable['orgBindings'],
          };
          ctrl.setBindings?.(cleanBindings);
          reply(id, type, origin, true, { ok: true });
          return;
        }
        case 'bridge:describeLocationAtTick': {
          if (
            payload.tick !== undefined &&
            (typeof payload.tick !== 'number' || !Number.isFinite(payload.tick))
          ) {
            reply(id, type, origin, false, {
              code: 'INVALID_PAYLOAD',
              message: 'tick must be a finite number when provided.',
            });
            return;
          }
          const tick = typeof payload.tick === 'number' ? payload.tick : ctrl.getState?.().tick ?? 0;
          const rawQuery = payload.query ?? {};
          if (!isPlainObject(rawQuery)) {
            reply(id, type, origin, false, {
              code: 'INVALID_PAYLOAD',
              message: 'query must be a plain object.',
            });
            return;
          }
          const cleanQuery: WorldMapLocationQuery = {};
          if (rawQuery.placeId !== undefined) {
            if (typeof rawQuery.placeId !== 'string') {
              reply(id, type, origin, false, { code: 'INVALID_PAYLOAD', message: 'query.placeId must be a string.' });
              return;
            }
            cleanQuery.placeId = rawQuery.placeId;
          }
          if (rawQuery.regionId !== undefined) {
            if (typeof rawQuery.regionId !== 'string') {
              reply(id, type, origin, false, { code: 'INVALID_PAYLOAD', message: 'query.regionId must be a string.' });
              return;
            }
            cleanQuery.regionId = rawQuery.regionId;
          }
          if (rawQuery.worldKey !== undefined) {
            if (typeof rawQuery.worldKey !== 'string') {
              reply(id, type, origin, false, { code: 'INVALID_PAYLOAD', message: 'query.worldKey must be a string.' });
              return;
            }
            cleanQuery.worldKey = rawQuery.worldKey;
          }
          if (rawQuery.coord !== undefined) {
            if (!isFiniteCoordTuple(rawQuery.coord)) {
              reply(id, type, origin, false, { code: 'INVALID_PAYLOAD', message: 'query.coord must be a finite [x, y] tuple.' });
              return;
            }
            cleanQuery.coord = [rawQuery.coord[0], rawQuery.coord[1]];
          }
          if (rawQuery.radius !== undefined) {
            if (typeof rawQuery.radius !== 'number' || !Number.isFinite(rawQuery.radius) || rawQuery.radius <= 0) {
              reply(id, type, origin, false, { code: 'INVALID_PAYLOAD', message: 'query.radius must be a positive finite number.' });
              return;
            }
            cleanQuery.radius = rawQuery.radius;
          }
          const summary = ctrl.describeLocationAtTick(tick, cleanQuery);
          reply(id, type, origin, true, { summary });
          return;
        }
        default:
          reply(id, type, origin, false, {
            code: 'UNKNOWN_BRIDGE_COMMAND',
            message: `Unsupported bridge command: ${String(type)}`,
          });
      }
    } catch (err) {
      reply(id, type, origin, false, {
        code: 'BRIDGE_HANDLER_ERROR',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  targetWindow?.addEventListener('message', onMessage);

  const emit = (type: BridgeEventType, payload: unknown): boolean => {
    if (!lockedOrigin) return false;
    return safePost(
      { protocol: BRIDGE_TRANSPORT_PROTOCOL, kind: 'event', type, payload } satisfies BridgeEventEnvelope,
      lockedOrigin,
    );
  };

  return {
    createForwardingCallbacks(local?: WorldMapCallbacks): WorldMapCallbacks {
      return {
        onTimeCursorChange: (tick: number) => {
          local?.onTimeCursorChange?.(tick);
          emit('bridge:timeCursorChange', { tick });
        },
        onSelectPin: (pin: MapActivityPin) => {
          local?.onSelectPin?.(pin);
          emit('bridge:selectPin', { pin });
        },
        onSelectOrg: (orgId: string, faction?: MapFactionInfo) => {
          local?.onSelectOrg?.(orgId, faction);
          emit('bridge:selectOrg', { orgId, faction });
        },
        onSelectRegion: (regionId: string, worldKey?: string) => {
          local?.onSelectRegion?.(regionId, worldKey);
          emit('bridge:selectRegion', { regionId, worldKey });
        },
        onSelectRoute: (routeId: string, route?: RouteDelta) => {
          local?.onSelectRoute?.(routeId, route);
          emit('bridge:selectRoute', { routeId, route });
        },
        onProposeDelta: (proposal: MapEditorProposal) => {
          local?.onProposeDelta?.(proposal);
          emit('bridge:proposeDelta', { proposal });
        },
        onRequestUnboundPlaces: local?.onRequestUnboundPlaces,
      };
    },
    emit,
    getLockedOrigin: () => lockedOrigin,
    destroy: () => {
      if (disposed) return;
      disposed = true;
      targetWindow?.removeEventListener('message', onMessage);
    },
  };
}
