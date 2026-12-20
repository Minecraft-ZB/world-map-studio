/**
 * World Map Studio — Secure `world-map-studio/v1` Host Bridge (iframe side)
 *
 * Pure TypeScript, zero React dependencies.
 * Decouples postMessage transport, strict origin allowlisting, anti-race handshake,
 * and inbound payload validation from underlying map engine & UI via callback injection.
 */

import {
  CURRENT_SCHEMA_VERSION,
  WMS_PROTOCOL_VERSION,
  type AppMode,
  type ValidationIssue,
  type WmsCommandMap,
  type WmsCommandMessage,
  type WmsCommandType,
  type WmsEventMap,
  type WmsEventType,
  type WmsResponseDataMap,
} from '../schema';
import {
  WMS_ERROR_CODES,
  createErrorResponseMessage,
  createEventMessage,
  createSuccessResponseMessage,
  isCommandMessage,
  isKnownCommandType,
  parseAllowedOrigins,
  validateCommandPayload,
} from './protocol';
import { normalizeOrigin } from './urlMode';

/* -------------------------------------------------------------------------- */
/* 1. Minimal Transport Abstractions (Browser Window & Headless Node Mocks)   */
/* -------------------------------------------------------------------------- */

export interface MessagePortTarget {
  postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void;
}

export interface MessageEventLike {
  data: unknown;
  origin: string;
  source: unknown;
}

export interface WindowLike {
  addEventListener(type: 'message', listener: (event: MessageEventLike) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEventLike) => void): void;
  parent?: MessagePortTarget | null;
  location?: { origin?: string; search?: string };
}

/* -------------------------------------------------------------------------- */
/* 2. Handler Injection & Bridge Contracts                                    */
/* -------------------------------------------------------------------------- */

export interface HostBridgeCommandContext {
  readonly commandId: string;
  readonly origin: string;
  readonly warnings: readonly ValidationIssue[];
}

export type WmsCommandHandler<T extends WmsCommandType> = (
  payload: WmsCommandMap[T],
  context: HostBridgeCommandContext,
) => Promise<WmsResponseDataMap[T]> | WmsResponseDataMap[T];

export type HostBridgeHandlers = {
  [K in WmsCommandType]?: WmsCommandHandler<K>;
};

export interface CreateHostBridgeOptions {
  /** Current running mode announced in `wms:ready` (default `'embed'`). */
  mode?: AppMode;
  /** Callback map implementing supported commands without coupling to React/engine internals. */
  handlers: HostBridgeHandlers;
  /** Explicit allowlist of exact host origins (each normalized; wildcards stripped). */
  allowedOrigins?: readonly string[];
  /** Comma-separated allowlist string (e.g. `VITE_EMBED_ALLOWED_ORIGINS`), used when `allowedOrigins` is omitted. */
  allowedOriginsEnv?: string;
  /** Optional `parentOrigin` parsed from launch URL for proactive handshake. */
  parentOrigin?: string;
  /** Optional explicit capability list; defaults to registered handler command names. */
  capabilities?: readonly string[];
  /** Debounce window in milliseconds for `viewport:change` events (default 120ms; 0 disables). */
  viewportDebounceMs?: number;
  /** Whether to immediately emit `wms:ready` when `parentOrigin` is already whitelisted (default `true`). */
  autoAnnounceReady?: boolean;
  /** Injectable window object for Node unit testing (defaults to global `window`). */
  targetWindow?: WindowLike;
  /** Injectable parent window target (defaults to `targetWindow.parent` when embedded). */
  parentWindow?: MessagePortTarget | null;
  /** Injectable current origin (defaults to `targetWindow.location?.origin`). */
  currentOrigin?: string;
  /** Optional callback fired when a verified host origin is locked. */
  onHandshake?: (lockedOrigin: string) => void;
  /** Optional debug callback invoked whenever an unauthorized message is silently dropped. */
  onRejectedMessage?: (reason: string, origin: string) => void;
}

export interface HostBridge {
  /** Emits a protocol event to the locked host origin (no-op until locked or after destroy). */
  emit<T extends WmsEventType>(eventType: T, payload: WmsEventMap[T]): boolean;
  /** Sends (or re-sends) `wms:ready` to the locked host origin if locked. */
  sendReady(): boolean;
  /** Returns the verified locked host origin, or `null` before handshake completes. */
  getLockedOrigin(): string | null;
  /** Returns the effective normalized allowlist used by this bridge. */
  getAllowedOrigins(): readonly string[];
  /** Returns true when a verified host origin has been locked and bridge is active. */
  isReady(): boolean;
  /** Returns true after `destroy()` has been called. */
  isDisposed(): boolean;
  /** Updates registered command handlers in place without tearing down the handshake. */
  updateHandlers(nextHandlers: Partial<HostBridgeHandlers>): void;
  /** Removes message listeners, clears pending debounce timers, and disables further emissions. */
  destroy(): void;
}

/* -------------------------------------------------------------------------- */
/* 3. Host Bridge Implementation                                              */
/* -------------------------------------------------------------------------- */

const DEFAULT_VIEWPORT_DEBOUNCE_MS = 120;

function resolveDefaultWindow(): WindowLike | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }
  return window as unknown as WindowLike;
}

function buildAllowedOriginSet(options: CreateHostBridgeOptions, currentOrigin?: string): Set<string> {
  if (options.allowedOrigins) {
    const normalized = new Set<string>();
    for (const candidate of options.allowedOrigins) {
      const clean = normalizeOrigin(candidate);
      if (clean) {
        normalized.add(clean);
      }
    }
    return normalized;
  }
  return new Set(parseAllowedOrigins(options.allowedOriginsEnv, currentOrigin));
}

function postMessageSafely(
  target: MessagePortTarget,
  message: unknown,
  targetOrigin: string,
  transfer?: Transferable[],
): boolean {
  // Absolute security guard: never allow wildcard postMessage targetOrigin.
  const safeOrigin = normalizeOrigin(targetOrigin);
  if (!safeOrigin) {
    return false;
  }
  if (transfer && transfer.length > 0) {
    try {
      target.postMessage(message, safeOrigin, transfer);
      return true;
    } catch {
      // Fallback without transfer list if mock/runtime rejects transferables
      target.postMessage(message, safeOrigin);
      return true;
    }
  }
  target.postMessage(message, safeOrigin);
  return true;
}

export function createHostBridge(options: CreateHostBridgeOptions): HostBridge {
  const mode: AppMode = options.mode ?? 'embed';
  const viewportDebounceMs = Math.max(0, options.viewportDebounceMs ?? DEFAULT_VIEWPORT_DEBOUNCE_MS);
  const targetWindow = options.targetWindow ?? resolveDefaultWindow();
  const currentOrigin = options.currentOrigin ?? targetWindow?.location?.origin;

  const resolvedParent: MessagePortTarget | null =
    options.parentWindow !== undefined
      ? options.parentWindow
      : targetWindow?.parent && (targetWindow.parent as unknown) !== (targetWindow as unknown)
        ? targetWindow.parent
        : null;

  const allowedOriginSet = buildAllowedOriginSet(options, currentOrigin);
  let handlers: HostBridgeHandlers = { ...options.handlers };
  let lockedOrigin: string | null = null;
  let readySent = false;
  let disposed = false;

  let viewportTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingViewportPayload: WmsEventMap['viewport:change'] | null = null;

  const getCapabilities = (): string[] => {
    if (options.capabilities) {
      return [...options.capabilities];
    }
    const caps = new Set<string>(['host:init']);
    for (const key of Object.keys(handlers) as WmsCommandType[]) {
      if (typeof handlers[key] === 'function') {
        caps.add(key);
      }
    }
    return Array.from(caps);
  };

  const emitImmediate = <T extends WmsEventType>(
    eventType: T,
    payload: WmsEventMap[T],
  ): boolean => {
    if (disposed || !lockedOrigin || !resolvedParent) {
      return false;
    }
    const message = createEventMessage(eventType, payload);
    return postMessageSafely(resolvedParent, message, lockedOrigin);
  };

  const sendReady = (): boolean => {
    if (disposed || !lockedOrigin || !resolvedParent) {
      return false;
    }
    const ok = emitImmediate('wms:ready', {
      protocolVersion: WMS_PROTOCOL_VERSION,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      mode,
      capabilities: getCapabilities(),
    });
    if (ok) {
      readySent = true;
    }
    return ok;
  };

  const emit = <T extends WmsEventType>(eventType: T, payload: WmsEventMap[T]): boolean => {
    if (disposed || !lockedOrigin || !resolvedParent) {
      return false;
    }

    if (eventType === 'viewport:change' && viewportDebounceMs > 0) {
      pendingViewportPayload = payload as WmsEventMap['viewport:change'];
      if (viewportTimer !== null) {
        clearTimeout(viewportTimer);
      }
      viewportTimer = setTimeout(() => {
        viewportTimer = null;
        if (!disposed && pendingViewportPayload) {
          const latest = pendingViewportPayload;
          pendingViewportPayload = null;
          emitImmediate('viewport:change', latest);
        }
      }, viewportDebounceMs);
      return true;
    }

    return emitImmediate(eventType, payload);
  };

  const dispatchCommand = async (
    msg: WmsCommandMessage,
    origin: string,
    justLocked: boolean,
  ): Promise<void> => {
    if (!resolvedParent || disposed) {
      return;
    }

    const commandType = msg.type;
    if (!isKnownCommandType(commandType)) {
      const errMsg = createErrorResponseMessage(msg.id, commandType, {
        code: WMS_ERROR_CODES.UNKNOWN_COMMAND,
        message: `不支持的指令类型：${String(commandType)}`,
      });
      postMessageSafely(resolvedParent, errMsg, origin);
      return;
    }

    const validation = validateCommandPayload(commandType, msg.payload);
    if (!validation.ok) {
      const errMsg = createErrorResponseMessage(msg.id, commandType, {
        code: validation.code,
        message: validation.message,
        details: validation.details,
      });
      postMessageSafely(resolvedParent, errMsg, origin);
      return;
    }

    const ctx: HostBridgeCommandContext = {
      commandId: msg.id,
      origin,
      warnings: validation.warnings,
    };

    try {
      if (commandType === 'host:init') {
        const initHandler = handlers['host:init'];
        const result: WmsResponseDataMap['host:init'] = initHandler
          ? await initHandler(validation.payload as WmsCommandMap['host:init'], ctx)
          : {
              protocolVersion: WMS_PROTOCOL_VERSION,
              schemaVersion: CURRENT_SCHEMA_VERSION,
              capabilities: getCapabilities(),
            };

        if (disposed) return;

        const response = createSuccessResponseMessage(msg.id, 'host:init', {
          protocolVersion: WMS_PROTOCOL_VERSION,
          schemaVersion: result.schemaVersion || CURRENT_SCHEMA_VERSION,
          capabilities:
            Array.isArray(result.capabilities) && result.capabilities.length > 0
              ? result.capabilities
              : getCapabilities(),
        });
        postMessageSafely(resolvedParent, response, origin);

        if (justLocked || !readySent) {
          sendReady();
        }
        return;
      }

      type NonInitCommandType = Exclude<WmsCommandType, 'host:init'>;
      const nonInitType: NonInitCommandType = commandType;
      const handler = handlers[nonInitType] as
        | ((
            payload: WmsCommandMap[NonInitCommandType],
            context: HostBridgeCommandContext,
          ) =>
            | Promise<WmsResponseDataMap[NonInitCommandType]>
            | WmsResponseDataMap[NonInitCommandType])
        | undefined;

      if (!handler) {
        const errMsg = createErrorResponseMessage(msg.id, nonInitType, {
          code: WMS_ERROR_CODES.UNSUPPORTED_COMMAND,
          message: `当前嵌入实例未注册指令处理器：${nonInitType}`,
        });
        postMessageSafely(resolvedParent, errMsg, origin);
        return;
      }

      const rawResult = await handler(
        validation.payload as WmsCommandMap[NonInitCommandType],
        ctx,
      );
      if (disposed) return;

      let finalResult: WmsResponseDataMap[NonInitCommandType] = rawResult;
      if (nonInitType === 'map:load' && validation.warnings.length > 0) {
        const loadResult = rawResult as WmsResponseDataMap['map:load'];
        const mergedWarnings = Array.from(
          new Set([
            ...validation.warnings.map((w) => w.message),
            ...(Array.isArray(loadResult.warnings) ? loadResult.warnings : []),
          ]),
        );
        finalResult = {
          ...loadResult,
          warnings: mergedWarnings,
        };
      }

      const response = createSuccessResponseMessage(msg.id, nonInitType, finalResult);

      if (
        nonInitType === 'export:snapshot' &&
        typeof ArrayBuffer !== 'undefined' &&
        (finalResult as WmsResponseDataMap['export:snapshot']).data instanceof ArrayBuffer
      ) {
        const buffer = (finalResult as WmsResponseDataMap['export:snapshot']).data as ArrayBuffer;
        postMessageSafely(resolvedParent, response, origin, [buffer]);
      } else {
        postMessageSafely(resolvedParent, response, origin);
      }
    } catch (error) {
      if (disposed) return;
      const errMsg = createErrorResponseMessage(msg.id, commandType, {
        code: WMS_ERROR_CODES.HANDLER_ERROR,
        message: error instanceof Error ? error.message : String(error),
      });
      postMessageSafely(resolvedParent, errMsg, origin);
    }
  };

  const onMessage = (event: MessageEventLike): void => {
    if (disposed) {
      return;
    }

    // 1. Strict event.source check — must originate from our exact parent window
    if (!resolvedParent || event.source !== resolvedParent) {
      options.onRejectedMessage?.('SOURCE_MISMATCH', String(event.origin ?? ''));
      return;
    }

    // 2. Strict origin normalization & allowlist / lock check
    const normalizedEventOrigin = normalizeOrigin(event.origin);
    if (!normalizedEventOrigin) {
      options.onRejectedMessage?.('INVALID_ORIGIN', String(event.origin ?? ''));
      return;
    }

    if (lockedOrigin !== null) {
      if (normalizedEventOrigin !== lockedOrigin) {
        options.onRejectedMessage?.('ORIGIN_MISMATCH', normalizedEventOrigin);
        return;
      }
    } else if (!allowedOriginSet.has(normalizedEventOrigin)) {
      options.onRejectedMessage?.('ORIGIN_NOT_ALLOWED', normalizedEventOrigin);
      return;
    }

    // 3. Silently ignore non-WMS traffic (browser extensions, dev server HMR, etc.)
    if (!isCommandMessage(event.data)) {
      return;
    }

    const msg = event.data;

    // 4. Anti-race handshake lock: before lockedOrigin is established, only `host:init` may lock it
    let justLocked = false;
    if (lockedOrigin === null) {
      if (msg.type !== 'host:init') {
        options.onRejectedMessage?.('HANDSHAKE_REQUIRED', normalizedEventOrigin);
        return;
      }
      lockedOrigin = normalizedEventOrigin;
      justLocked = true;
      options.onHandshake?.(lockedOrigin);
    }

    void dispatchCommand(msg, lockedOrigin, justLocked);
  };

  targetWindow?.addEventListener('message', onMessage);

  // Proactive URL-based handshake when `parentOrigin` is present and whitelisted
  if (options.parentOrigin && resolvedParent) {
    const normalizedParent = normalizeOrigin(options.parentOrigin);
    if (normalizedParent && allowedOriginSet.has(normalizedParent)) {
      lockedOrigin = normalizedParent;
      options.onHandshake?.(lockedOrigin);
      if (options.autoAnnounceReady !== false) {
        sendReady();
      }
    }
  }

  return {
    emit,
    sendReady,
    getLockedOrigin: () => lockedOrigin,
    getAllowedOrigins: () => Array.from(allowedOriginSet),
    isReady: () => !disposed && lockedOrigin !== null,
    isDisposed: () => disposed,
    updateHandlers: (nextHandlers: Partial<HostBridgeHandlers>) => {
      handlers = { ...handlers, ...nextHandlers };
    },
    destroy: () => {
      if (disposed) return;
      disposed = true;
      if (viewportTimer !== null) {
        clearTimeout(viewportTimer);
        viewportTimer = null;
      }
      pendingViewportPayload = null;
      targetWindow?.removeEventListener('message', onMessage);
    },
  };
}
