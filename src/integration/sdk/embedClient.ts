/**
 * World Map Studio — Zero-Dependency Promise Embedded Client SDK (`world-map-studio/v1`)
 *
 * Pure TypeScript, zero React dependencies.
 * Enables external websites to mount or attach to a World Map Studio `<iframe>`
 * with strict origin verification, anti-race handshake, request-response correlation,
 * timeout control, typed Living World commands, and clean event subscriptions.
 */

import {
  CURRENT_SCHEMA_VERSION,
  WMS_PROTOCOL_VERSION,
  type CreateSnapshotInput,
  type ExportGeoJsonOptions,
  type ExportPngOptions,
  type ExportSvgOptions,
  type GeneratorParams,
  type LayerVisibility,
  type MapDocumentV1,
  type ThemeId,
  type TransientOverlayPin,
  type UrlLaunchOptions,
  type WmsCommandMap,
  type WmsCommandType,
  type WmsEventMap,
  type WmsEventMessage,
  type WmsEventType,
  type WmsResponseDataMap,
  type WorldMutation,
} from '../../schema';
import type { MessageEventLike, MessagePortTarget, WindowLike } from '../hostBridge';
import {
  WMS_ERROR_CODES,
  createCommandMessage,
  isEventMessage,
  isResponseMessage,
} from '../protocol';
import { buildLaunchUrl, normalizeOrigin } from '../urlMode';

/* -------------------------------------------------------------------------- */
/* 1. Client Error & Options Contracts                                        */
/* -------------------------------------------------------------------------- */

export class WmsClientError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'WmsClientError';
    this.code = code;
    this.details = details;
  }
}

export interface IframeLike {
  readonly contentWindow: MessagePortTarget | null;
  src?: string;
  addEventListener?(type: 'load', listener: () => void): void;
  removeEventListener?(type: 'load', listener: () => void): void;
  remove?(): void;
}

export interface CreateWorldMapClientOptions {
  /** Existing iframe element (or headless mock) to attach to. */
  iframe?: IframeLike;
  /** Optional DOM container into which a new `<iframe>` will be mounted automatically. */
  container?: HTMLElement;
  /** URL of the World Map Studio app (required when mounting into `container`). */
  src?: string;
  /** Optional launch parameters merged onto `src` when mounting or updating iframe src. */
  launchOptions?: Partial<UrlLaunchOptions>;
  /** Exact expected origin of the embedded map iframe (derived from `src` if omitted; never `*`). */
  targetOrigin?: string;
  /** Default command timeout in milliseconds (default 15000ms). */
  timeoutMs?: number;
  /** Default readiness handshake timeout in milliseconds (default 15000ms). */
  readyTimeoutMs?: number;
  /** Handshake options sent in `host:init` during `ready()`. */
  initOptions?: WmsCommandMap['host:init'];
  /** Whether `ready()` proactively sends `host:init` to eliminate load races (default `true`). */
  autoInit?: boolean;
  /** Interval (ms) between proactive `host:init` probes while awaiting `ready()` (default 250ms). */
  initProbeIntervalMs?: number;
  /** Whether `destroy()` removes an iframe that was auto-created by this client (default `true`). */
  removeIframeOnDestroy?: boolean;
  /** Injectable host window for Node unit testing (defaults to global `window`). */
  hostWindow?: WindowLike;
}

export type WmsEventListener<T extends WmsEventType> = (
  payload: WmsEventMap[T],
  message: WmsEventMessage<T>,
) => void;

export interface WorldMapClient {
  readonly iframe: IframeLike | null;
  readonly targetOrigin: string;

  /** Resolves once the embedded map completes the `world-map-studio/v1` handshake. */
  ready(timeoutMs?: number): Promise<WmsEventMap['wms:ready']>;
  /** Sends an explicit `host:init` command to negotiate capabilities & initial view options. */
  init(options?: WmsCommandMap['host:init']): Promise<WmsResponseDataMap['host:init']>;

  /** Loads a complete `MapDocumentV1` into the embedded map. */
  loadDocument(document: MapDocumentV1): Promise<WmsResponseDataMap['map:load']>;
  /** Procedurally generates a new map from `seed` and optional `params`. */
  generate(
    seed: string,
    params?: Partial<GeneratorParams>,
    geography?: WmsCommandMap['map:generate']['geography'],
  ): Promise<WmsResponseDataMap['map:generate']>;
  /** Reserve sites and corridors and regenerate only the affected neighbourhoods. */
  planCity(request: WmsCommandMap['city:plan']): Promise<WmsResponseDataMap['city:plan']>;
  planAviation(request: WmsCommandMap['aviation:plan']): Promise<WmsResponseDataMap['aviation:plan']>;
  loadAtlas(archive:Blob,nodeId?:string):Promise<WmsResponseDataMap['atlas:load']>;
  exportAtlas(request?:WmsCommandMap['atlas:export']):Promise<WmsResponseDataMap['atlas:export']>;
  navigateAtlas(nodeId:string):Promise<WmsResponseDataMap['atlas:navigate']>;
  planHistory(request:WmsCommandMap['atlas:history']):Promise<WmsResponseDataMap['atlas:history']>;
  /** Retrieves the current map document as an object or canonical JSON string. */
  getDocument(format?: 'object' | 'json'): Promise<WmsResponseDataMap['map:getDocument']>;

  /** Centers viewport on a specific entity (optionally zooming and highlighting). */
  focusEntity(
    params: WmsCommandMap['view:focusEntity'],
  ): Promise<WmsResponseDataMap['view:focusEntity']>;
  /** Highlights one or more entities on the canvas. */
  highlightEntities(
    items: WmsCommandMap['view:highlightEntities']['items'],
    clearOthers?: boolean,
  ): Promise<WmsResponseDataMap['view:highlightEntities']>;
  /** Sets viewport center/zoom or fits the entire map. */
  setViewport(
    params: WmsCommandMap['view:setViewport'],
  ): Promise<WmsResponseDataMap['view:setViewport']>;
  /** Updates visibility of one or more map layers. */
  setLayers(
    visibility: Partial<LayerVisibility>,
  ): Promise<WmsResponseDataMap['view:setLayers']>;
  /** Switches the active visual theme (`parchment-fantasy` | `modern-atlas` | `dark-tactical`). */
  setTheme(themeId: ThemeId): Promise<WmsResponseDataMap['view:setTheme']>;
  /** Exports a PNG (`ArrayBuffer`), SVG (`string`), or GeoJSON (`string`) snapshot. */
  exportSnapshot(
    format: 'png' | 'svg' | 'geojson',
    options?: ExportPngOptions | ExportSvgOptions | ExportGeoJsonOptions,
  ): Promise<WmsResponseDataMap['export:snapshot']>;

  /** Applies a Living World mutation (single or `world:batch`) to evolve terrain, routes, cities, or realms. */
  mutateWorld(
    mutation: WorldMutation,
    options?: Omit<WmsCommandMap['world:mutate'], 'mutation'>,
  ): Promise<WmsResponseDataMap['world:mutate']>;
  /** Saves the current world state as a named chapter/era timeline snapshot. */
  saveSnapshot(input: CreateSnapshotInput): Promise<WmsResponseDataMap['timeline:snapshot']>;
  /** Switches the map to a saved snapshot ID (or `'base'` for initial world state). */
  switchSnapshot(snapshotId: string): Promise<WmsResponseDataMap['timeline:switch']>;
  /** Lists the base snapshot, all saved chapter snapshots, and event log count. */
  listSnapshots(): Promise<WmsResponseDataMap['timeline:list']>;

  /** Sets or appends transient dynamic overlay pins (parties, armies, quests) without dirtying the document. */
  setOverlayPins(
    namespace: string,
    pins: TransientOverlayPin[],
    replace?: boolean,
  ): Promise<WmsResponseDataMap['overlay:setPins']>;
  /** Clears transient overlay pins in a namespace, or all namespaces when omitted. */
  clearOverlays(namespace?: string): Promise<WmsResponseDataMap['overlay:clear']>;

  /** Generic low-level command sender with timeout & response correlation. */
  sendCommand<T extends WmsCommandType>(
    type: T,
    payload: WmsCommandMap[T],
    options?: { timeoutMs?: number },
  ): Promise<WmsResponseDataMap[T]>;

  /** Subscribes to a protocol event and returns an `unsubscribe()` function. */
  on<T extends WmsEventType>(eventType: T, listener: WmsEventListener<T>): () => void;
  /** Subscribes to the next occurrence of a protocol event and returns an `unsubscribe()` function. */
  once<T extends WmsEventType>(eventType: T, listener: WmsEventListener<T>): () => void;

  isReady(): boolean;
  isDisposed(): boolean;
  /** Cancels pending promises, removes event listeners, and cleans up auto-mounted iframe. */
  destroy(): void;
}

/* -------------------------------------------------------------------------- */
/* 2. Implementation                                                          */
/* -------------------------------------------------------------------------- */

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PROBE_INTERVAL_MS = 250;

interface PendingRequest {
  type: WmsCommandType;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

function resolveDefaultHostWindow(): WindowLike | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }
  return window as unknown as WindowLike;
}

function resolveTargetOrigin(
  explicitOrigin: string | undefined,
  src: string | undefined,
  hostWindow: WindowLike | undefined,
): string {
  if (explicitOrigin !== undefined) {
    const normalized = normalizeOrigin(explicitOrigin);
    if (!normalized) {
      throw new WmsClientError(
        WMS_ERROR_CODES.INVALID_PAYLOAD,
        `targetOrigin "${explicitOrigin}" 不是合法的精确 HTTP(S) 源，禁止使用通配符 "*"。`,
      );
    }
    return normalized;
  }

  const baseOrigin = hostWindow?.location?.origin;
  if (src) {
    try {
      const resolvedUrl = baseOrigin ? new URL(src, baseOrigin) : new URL(src);
      const normalized = normalizeOrigin(resolvedUrl.origin);
      if (normalized) {
        return normalized;
      }
    } catch {
      // Fall through to error
    }
  }

  const normalizedHost = normalizeOrigin(baseOrigin);
  if (normalizedHost) {
    return normalizedHost;
  }

  throw new WmsClientError(
    WMS_ERROR_CODES.INVALID_PAYLOAD,
    '必须提供合法的 targetOrigin 或完整 src，无法确定安全的 postMessage 目标源。',
  );
}

export function createWorldMapClient(options: CreateWorldMapClientOptions): WorldMapClient {
  const hostWindow = options.hostWindow ?? resolveDefaultHostWindow();
  const defaultTimeoutMs = Math.max(10, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const defaultReadyTimeoutMs = Math.max(10, options.readyTimeoutMs ?? defaultTimeoutMs);
  const probeIntervalMs = Math.max(10, options.initProbeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS);
  const autoInit = options.autoInit !== false;

  let createdIframe = false;
  let iframe: IframeLike | null = options.iframe ?? null;

  const hostOrigin = normalizeOrigin(hostWindow?.location?.origin) ?? undefined;
  const resolvedSrc = options.src
    ? buildLaunchUrl(options.src, {
        mode: 'embed',
        ...(hostOrigin ? { parentOrigin: hostOrigin } : {}),
        ...options.launchOptions,
      })
    : undefined;

  if (!iframe && options.container) {
    if (!resolvedSrc) {
      throw new WmsClientError(
        WMS_ERROR_CODES.INVALID_PAYLOAD,
        '使用 container 自动挂载 iframe 时必须提供 src 地址。',
      );
    }
    if (typeof document === 'undefined') {
      throw new WmsClientError(
        WMS_ERROR_CODES.NOT_CONNECTED,
        '当前非浏览器环境，无法自动创建 DOM iframe。',
      );
    }
    const el = document.createElement('iframe');
    el.src = resolvedSrc;
    el.style.width = '100%';
    el.style.height = '100%';
    el.style.border = '0';
    el.setAttribute('title', 'World Map Studio');
    options.container.appendChild(el);
    iframe = el;
    createdIframe = true;
  } else if (iframe && resolvedSrc) {
    iframe.src = resolvedSrc;
  }

  if (!iframe) {
    throw new WmsClientError(
      WMS_ERROR_CODES.INVALID_PAYLOAD,
      'createWorldMapClient 需要提供现有 iframe 或 container + src。',
    );
  }

  const targetOrigin = resolveTargetOrigin(
    options.targetOrigin,
    resolvedSrc ?? iframe.src,
    hostWindow,
  );

  let disposed = false;
  let readyPayload: WmsEventMap['wms:ready'] | null = null;
  const pending = new Map<string, PendingRequest>();
  const listeners = new Map<WmsEventType, Set<WmsEventListener<WmsEventType>>>();
  const readyWaiters = new Set<{
    resolve: (payload: WmsEventMap['wms:ready']) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  let probeTimer: ReturnType<typeof setInterval> | null = null;
  let probeInFlight = false;

  const stopProbe = (): void => {
    if (probeTimer !== null) {
      clearInterval(probeTimer);
      probeTimer = null;
    }
  };

  const resolveReady = (payload: WmsEventMap['wms:ready']): void => {
    if (readyPayload === null) {
      readyPayload = payload;
    }
    stopProbe();
    for (const waiter of readyWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(readyPayload);
    }
    readyWaiters.clear();
  };

  const dispatchEventListeners = <T extends WmsEventType>(msg: WmsEventMessage<T>): void => {
    const set = listeners.get(msg.type);
    if (!set || set.size === 0) {
      return;
    }
    for (const listener of Array.from(set)) {
      try {
        (listener as WmsEventListener<T>)(msg.payload, msg);
      } catch {
        // Keep other listeners isolated from subscriber errors
      }
    }
  };

  const onMessage = (event: MessageEventLike): void => {
    if (disposed || !iframe) {
      return;
    }

    // Strict source & origin verification against the exact embedded iframe
    if (!iframe.contentWindow || event.source !== iframe.contentWindow) {
      return;
    }
    if (normalizeOrigin(event.origin) !== targetOrigin) {
      return;
    }

    const data = event.data;
    if (isResponseMessage(data)) {
      const req = pending.get(data.replyTo);
      if (!req) {
        return;
      }
      pending.delete(data.replyTo);
      clearTimeout(req.timer);

      if (data.ok) {
        req.resolve(data.data);
      } else {
        req.reject(new WmsClientError(data.error.code, data.error.message, data.error.details));
      }
      return;
    }

    if (isEventMessage(data)) {
      if (data.type === 'wms:ready') {
        resolveReady(data.payload as WmsEventMap['wms:ready']);
      }
      dispatchEventListeners(data);
    }
  };

  const sendCommand = <T extends WmsCommandType>(
    type: T,
    payload: WmsCommandMap[T],
    cmdOptions?: { timeoutMs?: number },
  ): Promise<WmsResponseDataMap[T]> => {
    if (disposed) {
      return Promise.reject(
        new WmsClientError(WMS_ERROR_CODES.DISPOSED, 'WorldMapClient 已销毁，无法发送指令。'),
      );
    }

    const contentWindow = iframe?.contentWindow;
    if (!contentWindow) {
      return Promise.reject(
        new WmsClientError(
          WMS_ERROR_CODES.NOT_CONNECTED,
          'iframe.contentWindow 不可用，地图窗口尚未挂载或已卸载。',
        ),
      );
    }

    const msg = createCommandMessage(type, payload);
    const timeout = Math.max(10, cmdOptions?.timeoutMs ?? defaultTimeoutMs);

    return new Promise<WmsResponseDataMap[T]>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(msg.id);
        reject(
          new WmsClientError(
            WMS_ERROR_CODES.TIMEOUT,
            `指令 "${type}" 在 ${timeout}ms 内未收到地图响应。`,
          ),
        );
      }, timeout);

      pending.set(msg.id, {
        type,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      try {
        contentWindow.postMessage(msg, targetOrigin);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(msg.id);
        reject(
          new WmsClientError(
            WMS_ERROR_CODES.NOT_CONNECTED,
            err instanceof Error ? err.message : String(err),
          ),
        );
      }
    });
  };

  const tryInitProbe = (): void => {
    if (disposed || readyPayload !== null || probeInFlight || !iframe?.contentWindow) {
      return;
    }
    probeInFlight = true;
    const probeTimeout = Math.min(2000, defaultReadyTimeoutMs);
    void sendCommand('host:init', options.initOptions ?? {}, { timeoutMs: probeTimeout })
      .then((res) => {
        probeInFlight = false;
        if (!disposed && readyPayload === null) {
          resolveReady({
            protocolVersion: res.protocolVersion ?? WMS_PROTOCOL_VERSION,
            schemaVersion: res.schemaVersion ?? CURRENT_SCHEMA_VERSION,
            mode: options.launchOptions?.mode ?? 'embed',
            capabilities: res.capabilities,
          });
        }
      })
      .catch(() => {
        probeInFlight = false;
      });
  };

  const onIframeLoad = (): void => {
    if (autoInit && !disposed && readyPayload === null) {
      tryInitProbe();
    }
  };

  hostWindow?.addEventListener('message', onMessage);
  iframe.addEventListener?.('load', onIframeLoad);

  const ready = (timeoutMs?: number): Promise<WmsEventMap['wms:ready']> => {
    if (disposed) {
      return Promise.reject(
        new WmsClientError(WMS_ERROR_CODES.DISPOSED, 'WorldMapClient 已销毁。'),
      );
    }
    if (readyPayload !== null) {
      return Promise.resolve(readyPayload);
    }

    const timeout = Math.max(10, timeoutMs ?? defaultReadyTimeoutMs);
    return new Promise<WmsEventMap['wms:ready']>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          readyWaiters.delete(waiter);
          if (readyWaiters.size === 0) {
            stopProbe();
          }
          reject(
            new WmsClientError(
              WMS_ERROR_CODES.TIMEOUT,
              `等待地图握手就绪（wms:ready）超时（${timeout}ms）。`,
            ),
          );
        }, timeout),
      };
      readyWaiters.add(waiter);

      if (autoInit) {
        tryInitProbe();
        if (probeTimer === null) {
          probeTimer = setInterval(() => {
            if (disposed || readyPayload !== null || readyWaiters.size === 0) {
              stopProbe();
              return;
            }
            tryInitProbe();
          }, probeIntervalMs);
        }
      }
    });
  };

  const on = <T extends WmsEventType>(
    eventType: T,
    listener: WmsEventListener<T>,
  ): (() => void) => {
    let set = listeners.get(eventType);
    if (!set) {
      set = new Set();
      listeners.set(eventType, set);
    }
    set.add(listener as WmsEventListener<WmsEventType>);
    return () => {
      set?.delete(listener as WmsEventListener<WmsEventType>);
      if (set && set.size === 0) {
        listeners.delete(eventType);
      }
    };
  };

  const once = <T extends WmsEventType>(
    eventType: T,
    listener: WmsEventListener<T>,
  ): (() => void) => {
    const unsubscribe = on(eventType, (payload, message) => {
      unsubscribe();
      listener(payload, message);
    });
    return unsubscribe;
  };

  const destroy = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    stopProbe();
    hostWindow?.removeEventListener('message', onMessage);
    iframe?.removeEventListener?.('load', onIframeLoad);

    const disposeError = new WmsClientError(
      WMS_ERROR_CODES.DISPOSED,
      'WorldMapClient 已被销毁，未完成的请求已中止。',
    );
    for (const req of pending.values()) {
      clearTimeout(req.timer);
      req.reject(disposeError);
    }
    pending.clear();

    for (const waiter of readyWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(disposeError);
    }
    readyWaiters.clear();
    listeners.clear();

    if (createdIframe && options.removeIframeOnDestroy !== false) {
      iframe?.remove?.();
    }
  };

  return {
    iframe,
    targetOrigin,
    ready,
    init: (initOptions = {}) => sendCommand('host:init', initOptions),
    loadDocument: (document) => sendCommand('map:load', { document }),
    generate: (seed, params, geography) =>
      sendCommand('map:generate', { seed, ...(params && { params }), ...(geography && { geography }) }),
    planCity: (request) => sendCommand('city:plan',request),
    planAviation: (request) => sendCommand('aviation:plan',request),
    loadAtlas: (archive,nodeId) => sendCommand('atlas:load',{archive,nodeId}),
    exportAtlas: async (request = {}) => {
      const result = await sendCommand('atlas:export',request);
      if (request.mode === 'share' && result.mode !== 'share')
        throw new Error('对端未确认清理历史，已停止分享。');
      return result;
    },
    navigateAtlas: nodeId => sendCommand('atlas:navigate',{nodeId}),
    planHistory: request => sendCommand('atlas:history',request),
    getDocument: (format) =>
      sendCommand('map:getDocument', format ? { format } : {}),
    focusEntity: (params) => sendCommand('view:focusEntity', params),
    highlightEntities: (items, clearOthers) =>
      sendCommand(
        'view:highlightEntities',
        clearOthers !== undefined ? { items, clearOthers } : { items },
      ),
    setViewport: (params) => sendCommand('view:setViewport', params),
    setLayers: (visibility) => sendCommand('view:setLayers', { visibility }),
    setTheme: (themeId) => sendCommand('view:setTheme', { themeId }),
    exportSnapshot: (format, exportOptions) =>
      sendCommand(
        'export:snapshot',
        exportOptions !== undefined ? { format, options: exportOptions } : { format },
      ),
    mutateWorld: (mutation, mutateOptions) =>
      sendCommand('world:mutate', { mutation, ...mutateOptions }),
    saveSnapshot: (input) => sendCommand('timeline:snapshot', input),
    switchSnapshot: (snapshotId) => sendCommand('timeline:switch', { snapshotId }),
    listSnapshots: () => sendCommand('timeline:list', {}),
    setOverlayPins: (namespace, pins, replace) =>
      sendCommand(
        'overlay:setPins',
        replace !== undefined ? { namespace, pins, replace } : { namespace, pins },
      ),
    clearOverlays: (namespace) =>
      sendCommand('overlay:clear', namespace !== undefined ? { namespace } : {}),
    sendCommand,
    on,
    once,
    isReady: () => !disposed && readyPayload !== null,
    isDisposed: () => disposed,
    destroy,
  };
}
