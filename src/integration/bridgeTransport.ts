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

    const { id, type, payload } = event.data;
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
          const opts = payload.opts as SetTimeCursorOptions | undefined;
          ctrl.setTimeCursor(tick, opts);
          reply(id, type, origin, true, { tick });
          return;
        }
        case 'bridge:focusTarget': {
          ctrl.focusTarget((payload.target ?? payload) as WorldMapFocusTarget);
          reply(id, type, origin, true, { ok: true });
          return;
        }
        case 'bridge:setHighlightEntities': {
          const ids = Array.isArray(payload.entityIds)
            ? payload.entityIds.filter((x): x is string => typeof x === 'string')
            : [];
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
          ctrl.setLayerVisibility((payload.mask ?? {}) as Partial<WorldMapLayerMask>);
          reply(id, type, origin, true, { ok: true });
          return;
        }
        case 'bridge:setActiveWorld': {
          if (typeof payload.worldKey === 'string') {
            ctrl.setActiveWorld?.(payload.worldKey);
          }
          reply(id, type, origin, true, { ok: true });
          return;
        }
        case 'bridge:setBindings': {
          if (payload.bindings && typeof payload.bindings === 'object') {
            ctrl.setBindings?.(payload.bindings as MapBindingTable);
          }
          reply(id, type, origin, true, { ok: true });
          return;
        }
        case 'bridge:describeLocationAtTick': {
          const tick = typeof payload.tick === 'number' ? payload.tick : ctrl.getState?.().tick ?? 0;
          const query = (payload.query ?? {}) as WorldMapLocationQuery;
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
