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
  isOpaqueIdValid,
  isSafeCssColor,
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
import { sanitizeUnsafeObject } from '../schema/sanitize';
import type { MessageEventLike, MessagePortTarget, WindowLike } from './hostBridge';
import { isOriginAllowed, parseAllowedOrigins } from './protocol';
import { normalizeOrigin } from './urlMode';

export const BRIDGE_TRANSPORT_PROTOCOL = 'world-map-bridge/v1' as const;

export type BridgeCommandType =
  | 'bridge:init'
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

const VALID_LAYER_MASK_KEYS = new Set<keyof WorldMapLayerMask>([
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
const VALID_FOCUS_ID_KEYS = new Set([
  'placeId',
  'regionId',
  'orgId',
  'entityId',
  'routeId',
  'pinId',
  'worldKey',
]);
const MAX_BRIDGE_HIGHLIGHTS = 500;
const MAX_BRIDGE_BINDINGS = 2000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isFiniteCoord(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'number' &&
    Number.isFinite(value[0]) &&
    Math.abs(value[0]) <= 1e7 &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[1]) &&
    Math.abs(value[1]) <= 1e7
  );
}

function isBridgeCommandEnvelope(value: unknown): value is BridgeCommandEnvelope {
  if (!isPlainRecord(value)) return false;
  return (
    value.protocol === BRIDGE_TRANSPORT_PROTOCOL &&
    value.kind === 'command' &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    value.id.length <= 256 &&
    typeof value.type === 'string' &&
    value.type.startsWith('bridge:') &&
    isPlainRecord(value.payload)
  );
}

function validateBindingsTable(raw: unknown): MapBindingTable | null {
  const cleaned = sanitizeUnsafeObject(raw).value;
  if (!isPlainRecord(cleaned)) return null;
  const out: MapBindingTable = {
    placeBindings: Object.create(null) as MapBindingTable['placeBindings'],
    orgBindings: Object.create(null) as MapBindingTable['orgBindings'],
  };
  if (cleaned.placeBindings !== undefined) {
    if (!isPlainRecord(cleaned.placeBindings)) return null;
    const keys = Object.keys(cleaned.placeBindings);
    if (keys.length > MAX_BRIDGE_BINDINGS) return null;
    for (const k of keys) {
      if (!isOpaqueIdValid(k)) return null;
      const entry = cleaned.placeBindings[k];
      if (!isPlainRecord(entry) || !isFiniteCoord(entry.coord)) return null;
      if (entry.regionId !== undefined && !isOpaqueIdValid(entry.regionId)) return null;
      if (entry.worldKey !== undefined && !isOpaqueIdValid(entry.worldKey)) return null;
      if (entry.label !== undefined && typeof entry.label !== 'string') return null;
      if (entry.kind !== undefined && typeof entry.kind !== 'string') return null;
      out.placeBindings[k] = {
        coord: [entry.coord[0], entry.coord[1]],
        ...(entry.regionId !== undefined ? { regionId: entry.regionId } : {}),
        ...(entry.worldKey !== undefined ? { worldKey: entry.worldKey } : {}),
        ...(entry.label !== undefined ? { label: entry.label } : {}),
        ...(entry.kind !== undefined ? { kind: entry.kind } : {}),
      };
    }
  }
  if (cleaned.orgBindings !== undefined) {
    if (!isPlainRecord(cleaned.orgBindings)) return null;
    const keys = Object.keys(cleaned.orgBindings);
    if (keys.length > MAX_BRIDGE_BINDINGS) return null;
    for (const k of keys) {
      if (!isOpaqueIdValid(k)) return null;
      const entry = cleaned.orgBindings[k];
      if (!isPlainRecord(entry)) return null;
      if (entry.color !== undefined && !isSafeCssColor(entry.color)) return null;
      if (entry.borderColor !== undefined && !isSafeCssColor(entry.borderColor)) return null;
      if (entry.label !== undefined && typeof entry.label !== 'string') return null;
      if (entry.emblem !== undefined && typeof entry.emblem !== 'string') return null;
      if (entry.worldKey !== undefined && !isOpaqueIdValid(entry.worldKey)) return null;
      out.orgBindings[k] = {
        ...(entry.color !== undefined ? { color: entry.color } : {}),
        ...(entry.borderColor !== undefined ? { borderColor: entry.borderColor } : {}),
        ...(entry.label !== undefined ? { label: entry.label } : {}),
        ...(entry.emblem !== undefined ? { emblem: entry.emblem } : {}),
        ...(entry.worldKey !== undefined ? { worldKey: entry.worldKey } : {}),
      };
    }
  }
  return out;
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
      // BRG-11: Require explicit `bridge:init` handshake before locking host origin!
      if (event.data.type !== 'bridge:init') {
        return;
      }
      lockedOrigin = origin;
    }

    const { id, type } = event.data;
    const sanitizedPayload = sanitizeUnsafeObject(event.data.payload).value;
    if (!isPlainRecord(sanitizedPayload)) {
      reply(id, type, origin, false, {
        code: 'INVALID_PAYLOAD',
        message: 'payload must be a plain object.',
      });
      return;
    }
    const payload = sanitizedPayload;
    const ctrl = options.controller;

    try {
      switch (type) {
        case 'bridge:init': {
          reply(id, type, origin, true, { schemaVersion: BRIDGE_SCHEMA_VERSION, ok: true });
          safePost(
            {
              protocol: BRIDGE_TRANSPORT_PROTOCOL,
              kind: 'event',
              type: 'bridge:ready',
              payload: { schemaVersion: BRIDGE_SCHEMA_VERSION },
            } satisfies BridgeEventEnvelope,
            origin,
          );
          return;
        }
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
            if (!isPlainRecord(payload.opts)) {
              reply(id, type, origin, false, { code: 'INVALID_OPTS', message: 'opts must be a plain object.' });
              return;
            }
            opts = {};
            if (typeof payload.opts.silent === 'boolean') opts.silent = payload.opts.silent;
            if (typeof payload.opts.animate === 'boolean') opts.animate = payload.opts.animate;
          }
          ctrl.setTimeCursor(tick, opts);
          reply(id, type, origin, true, { tick });
          return;
        }
        case 'bridge:focusTarget': {
          const rawTarget = payload.target ?? payload;
          if (!isPlainRecord(rawTarget)) {
            reply(id, type, origin, false, { code: 'INVALID_TARGET', message: 'focus target must be a plain object.' });
            return;
          }
          const cleanTarget: WorldMapFocusTarget = {};
          if (rawTarget.coord !== undefined) {
            const c = rawTarget.coord;
            if (
              !Array.isArray(c) ||
              c.length !== 2 ||
              typeof c[0] !== 'number' ||
              typeof c[1] !== 'number' ||
              !Number.isFinite(c[0]) ||
              !Number.isFinite(c[1])
            ) {
              reply(id, type, origin, false, {
                code: 'INVALID_COORD',
                message: 'coord must be a pair of finite numbers.',
              });
              return;
            }
          }
          for (const key of VALID_FOCUS_ID_KEYS) {
            const v = rawTarget[key];
            if (v === undefined) continue;
            if (!isOpaqueIdValid(v)) {
              reply(id, type, origin, false, { code: 'INVALID_OPAQUE_ID', message: `Invalid ${key} in focusTarget.` });
              return;
            }
            cleanTarget[key as keyof WorldMapFocusTarget] = v;
          }
          ctrl.focusTarget(cleanTarget);
          reply(id, type, origin, true, { ok: true });
          return;
        }
        case 'bridge:setHighlightEntities': {
          if (!Array.isArray(payload.entityIds) || payload.entityIds.length > MAX_BRIDGE_HIGHLIGHTS) {
            reply(id, type, origin, false, {
              code: 'INVALID_HIGHLIGHTS',
              message: `entityIds must be an array of at most ${MAX_BRIDGE_HIGHLIGHTS} valid opaque IDs.`,
            });
            return;
          }
          const ids: string[] = [];
          for (const x of payload.entityIds) {
            if (!isOpaqueIdValid(x)) {
              reply(id, type, origin, false, {
                code: 'INVALID_OPAQUE_ID',
                message: 'All entityIds must be valid opaque strings.',
              });
              return;
            }
            ids.push(x);
          }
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
          if (!isPlainRecord(payload.mask)) {
            reply(id, type, origin, false, { code: 'INVALID_MASK', message: 'mask must be a plain object.' });
            return;
          }
          const cleanMask: Partial<WorldMapLayerMask> = {};
          for (const k of VALID_LAYER_MASK_KEYS) {
            const v = payload.mask[k];
            if (v === undefined) continue;
            if (typeof v !== 'boolean') {
              reply(id, type, origin, false, { code: 'INVALID_MASK', message: `mask.${k} must be boolean.` });
              return;
            }
            cleanMask[k] = v;
          }
          ctrl.setLayerVisibility(cleanMask);
          reply(id, type, origin, true, { ok: true });
          return;
        }
        case 'bridge:setActiveWorld': {
          if (!isOpaqueIdValid(payload.worldKey)) {
            reply(id, type, origin, false, { code: 'INVALID_OPAQUE_ID', message: 'worldKey must be a valid opaque string.' });
            return;
          }
          ctrl.setActiveWorld?.(payload.worldKey);
          reply(id, type, origin, true, { ok: true });
          return;
        }
        case 'bridge:setBindings': {
          const cleanBindings = validateBindingsTable(payload.bindings);
          if (!cleanBindings) {
            reply(id, type, origin, false, { code: 'INVALID_BINDINGS', message: 'Invalid bindings table.' });
            return;
          }
          ctrl.setBindings?.(cleanBindings);
          reply(id, type, origin, true, { ok: true });
          return;
        }
        case 'bridge:describeLocationAtTick': {
          const tick = payload.tick !== undefined ? payload.tick : ctrl.getState?.().tick ?? 0;
          if (typeof tick !== 'number' || !Number.isFinite(tick)) {
            reply(id, type, origin, false, { code: 'INVALID_TICK', message: 'tick must be a finite number.' });
            return;
          }
          const rawQuery = payload.query ?? {};
          if (!isPlainRecord(rawQuery)) {
            reply(id, type, origin, false, { code: 'INVALID_QUERY', message: 'query must be a plain object.' });
            return;
          }
          const query: WorldMapLocationQuery = {};
          if (rawQuery.regionId !== undefined) {
            if (!isOpaqueIdValid(rawQuery.regionId)) {
              reply(id, type, origin, false, { code: 'INVALID_OPAQUE_ID', message: 'Invalid regionId.' });
              return;
            }
            query.regionId = rawQuery.regionId;
          }
          if (rawQuery.placeId !== undefined) {
            if (!isOpaqueIdValid(rawQuery.placeId)) {
              reply(id, type, origin, false, { code: 'INVALID_OPAQUE_ID', message: 'Invalid placeId.' });
              return;
            }
            query.placeId = rawQuery.placeId;
          }
          if (rawQuery.worldKey !== undefined) {
            if (!isOpaqueIdValid(rawQuery.worldKey)) {
              reply(id, type, origin, false, { code: 'INVALID_OPAQUE_ID', message: 'Invalid worldKey.' });
              return;
            }
            query.worldKey = rawQuery.worldKey;
          }
          if (rawQuery.coord !== undefined) {
            if (!isFiniteCoord(rawQuery.coord)) {
              reply(id, type, origin, false, { code: 'INVALID_COORD', message: 'Invalid coord.' });
              return;
            }
            query.coord = [rawQuery.coord[0], rawQuery.coord[1]];
          }
          if (rawQuery.radius !== undefined) {
            if (typeof rawQuery.radius !== 'number' || !Number.isFinite(rawQuery.radius) || rawQuery.radius <= 0) {
              reply(id, type, origin, false, { code: 'INVALID_RADIUS', message: 'radius must be a positive finite number.' });
              return;
            }
            query.radius = rawQuery.radius;
          }
          const summary = ctrl.describeLocationAtTick(tick, query);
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
