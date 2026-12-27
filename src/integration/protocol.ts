/**
 * World Map Studio — `world-map-studio/v1` PostMessage Protocol Helpers,
 * Strict Origin Allowlist Security, Envelope Builders & Runtime Payload Validators.
 *
 * Pure TypeScript, zero React dependencies.
 */

import { z } from 'zod';
import { aviationSchema, planCommandSchema } from '../schema/cityPlan';
import { geographySchema } from '../schema/geography';
import {
  ALL_CONTINENT_TEMPLATES,
  ALL_LAYER_IDS,
  ALL_THEME_IDS,
  WMS_PROTOCOL_VERSION,
  sanitizeUnsafeObject,
  validateDocument,
  validateOverlayPin,
  validateWorldMutation,
  type ProtocolMessage,
  type TransientOverlayPin,
  type ValidationIssue,
  type WmsCommandMap,
  type WmsCommandMessage,
  type WmsCommandType,
  type WmsErrorResponseMessage,
  type WmsEventMap,
  type WmsEventMessage,
  type WmsEventType,
  type WmsResponseDataMap,
  type WmsResponseMessage,
  type WmsSuccessResponseMessage,
} from '../schema';
import { normalizeOrigin } from './urlMode';

/* -------------------------------------------------------------------------- */
/* 1. Protocol Constants & Error Codes                                        */
/* -------------------------------------------------------------------------- */

export const ALL_WMS_COMMAND_TYPES = [
  'host:init',
  'map:load',
  'map:generate',
  'city:plan',
  'aviation:plan',
  'atlas:load',
  'atlas:export',
  'atlas:navigate',
  'atlas:history',
  'map:getDocument',
  'view:focusEntity',
  'view:highlightEntities',
  'view:setViewport',
  'view:setLayers',
  'view:setTheme',
  'export:snapshot',
  'world:mutate',
  'timeline:snapshot',
  'timeline:switch',
  'timeline:list',
  'overlay:setPins',
  'overlay:clear',
] as const satisfies readonly WmsCommandType[];

export const ALL_WMS_EVENT_TYPES = [
  'wms:ready',
  'entity:click',
  'overlay:click',
  'canvas:click',
  'viewport:change',
  'document:change',
  'world:mutated',
  'timeline:changed',
  'wms:error',
] as const satisfies readonly WmsEventType[];

export const DEFAULT_WMS_CAPABILITIES: readonly string[] = [...ALL_WMS_COMMAND_TYPES];

export const WMS_ERROR_CODES = {
  INVALID_PAYLOAD: 'INVALID_PAYLOAD',
  INVALID_DOCUMENT: 'INVALID_DOCUMENT',
  INVALID_MUTATION: 'INVALID_MUTATION',
  INVALID_OVERLAY_PINS: 'INVALID_OVERLAY_PINS',
  UNKNOWN_COMMAND: 'UNKNOWN_COMMAND',
  UNSUPPORTED_COMMAND: 'UNSUPPORTED_COMMAND',
  HANDLER_ERROR: 'HANDLER_ERROR',
  TIMEOUT: 'TIMEOUT',
  DISPOSED: 'DISPOSED',
  NOT_CONNECTED: 'NOT_CONNECTED',
} as const;

export type WmsErrorCode = (typeof WMS_ERROR_CODES)[keyof typeof WMS_ERROR_CODES];

const COMMAND_TYPE_SET = new Set<string>(ALL_WMS_COMMAND_TYPES);
const EVENT_TYPE_SET = new Set<string>(ALL_WMS_EVENT_TYPES);

/* -------------------------------------------------------------------------- */
/* 2. Strict Origin Allowlist Parsing                                         */
/* -------------------------------------------------------------------------- */

/**
 * Parses allowed postMessage origins from a comma-separated environment string
 * (such as `VITE_EMBED_ALLOWED_ORIGINS`) plus the current same-origin.
 *
 * Security invariants:
 * - Always excludes wildcard (`*`), `null`, non-http(s) schemes, and malformed URLs.
 * - When `envValue` is empty/undefined, restricts strictly to `currentOrigin` (same-origin).
 */
export function parseAllowedOrigins(envValue?: string, currentOrigin?: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();

  const addOrigin = (raw: string | null | undefined): void => {
    const normalized = normalizeOrigin(raw);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  };

  const resolvedCurrent =
    currentOrigin !== undefined
      ? currentOrigin
      : typeof window !== 'undefined' && typeof window.location?.origin === 'string'
        ? window.location.origin
        : undefined;

  addOrigin(resolvedCurrent);

  if (typeof envValue === 'string' && envValue.trim().length > 0) {
    for (const part of envValue.split(',')) {
      addOrigin(part);
    }
  }

  return result;
}

/**
 * Checks whether `candidateOrigin` strictly matches one of the normalized `allowedOrigins`.
 */
export function isOriginAllowed(
  candidateOrigin: string | null | undefined,
  allowedOrigins: readonly string[] | ReadonlySet<string>,
): boolean {
  const normalized = normalizeOrigin(candidateOrigin);
  if (!normalized) {
    return false;
  }
  if (allowedOrigins instanceof Set) {
    return allowedOrigins.has(normalized);
  }
  for (const allowed of allowedOrigins) {
    if (normalizeOrigin(allowed) === normalized) {
      return true;
    }
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* 3. Envelope Builders & Type Guards                                         */
/* -------------------------------------------------------------------------- */

let messageCounter = 0;

export function createProtocolMessageId(prefix = 'wms'): string {
  messageCounter += 1;
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${messageCounter}_${rand}`;
}

export function createCommandMessage<T extends WmsCommandType>(
  type: T,
  payload: WmsCommandMap[T],
  id?: string,
): WmsCommandMessage<T> {
  return {
    protocol: WMS_PROTOCOL_VERSION,
    kind: 'command',
    id: id ?? createProtocolMessageId('cmd'),
    type,
    timestamp: Date.now(),
    payload,
  };
}

export function createSuccessResponseMessage<T extends WmsCommandType>(
  replyTo: string,
  type: T,
  data: WmsResponseDataMap[T],
  id?: string,
): WmsSuccessResponseMessage<T> {
  return {
    protocol: WMS_PROTOCOL_VERSION,
    kind: 'response',
    id: id ?? createProtocolMessageId('res'),
    replyTo,
    type,
    timestamp: Date.now(),
    ok: true,
    data,
  };
}

export function createErrorResponseMessage<T extends WmsCommandType>(
  replyTo: string,
  type: T,
  error: { code: string; message: string; details?: unknown },
  id?: string,
): WmsErrorResponseMessage<T> {
  return {
    protocol: WMS_PROTOCOL_VERSION,
    kind: 'response',
    id: id ?? createProtocolMessageId('err'),
    replyTo,
    type,
    timestamp: Date.now(),
    ok: false,
    error,
  };
}

export function createEventMessage<T extends WmsEventType>(
  type: T,
  payload: WmsEventMap[T],
  id?: string,
): WmsEventMessage<T> {
  return {
    protocol: WMS_PROTOCOL_VERSION,
    kind: 'event',
    id: id ?? createProtocolMessageId('evt'),
    type,
    timestamp: Date.now(),
    payload,
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isKnownCommandType(value: unknown): value is WmsCommandType {
  return typeof value === 'string' && COMMAND_TYPE_SET.has(value);
}

export function isKnownEventType(value: unknown): value is WmsEventType {
  return typeof value === 'string' && EVENT_TYPE_SET.has(value);
}

export function isCommandMessage(value: unknown): value is WmsCommandMessage {
  if (!isObjectRecord(value)) return false;
  return (
    value.protocol === WMS_PROTOCOL_VERSION &&
    value.kind === 'command' &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.type === 'string' &&
    typeof value.timestamp === 'number' &&
    'payload' in value
  );
}

export function isResponseMessage(value: unknown): value is WmsResponseMessage {
  if (!isObjectRecord(value)) return false;
  if (
    value.protocol !== WMS_PROTOCOL_VERSION ||
    value.kind !== 'response' ||
    typeof value.id !== 'string' ||
    typeof value.replyTo !== 'string' ||
    typeof value.type !== 'string' ||
    typeof value.timestamp !== 'number' ||
    typeof value.ok !== 'boolean'
  ) {
    return false;
  }
  if (value.ok) {
    return 'data' in value;
  }
  return (
    isObjectRecord(value.error) &&
    typeof value.error.code === 'string' &&
    typeof value.error.message === 'string'
  );
}

export function isEventMessage(value: unknown): value is WmsEventMessage {
  if (!isObjectRecord(value)) return false;
  return (
    value.protocol === WMS_PROTOCOL_VERSION &&
    value.kind === 'event' &&
    typeof value.id === 'string' &&
    isKnownEventType(value.type) &&
    typeof value.timestamp === 'number' &&
    'payload' in value
  );
}

export function isProtocolMessage(value: unknown): value is ProtocolMessage {
  return isCommandMessage(value) || isResponseMessage(value) || isEventMessage(value);
}

/* -------------------------------------------------------------------------- */
/* 4. Runtime Inbound Command Payload Validation                              */
/* -------------------------------------------------------------------------- */

const finiteNumber = z.number().finite();
const vec2Schema = z.tuple([finiteNumber, finiteNumber]);
const entityLayerSchema = z.enum(['regions', 'realms', 'settlements', 'routes', 'annotations']);
const themeIdSchema = z.enum(ALL_THEME_IDS);
const continentTemplateSchema = z.enum(ALL_CONTINENT_TEMPLATES);

const partialLayerVisibilityShape: Record<string, z.ZodTypeAny> = {};
for (const layerId of ALL_LAYER_IDS) {
  partialLayerVisibilityShape[layerId] = z.boolean().optional();
}
const partialLayerVisibilitySchema = z.object(partialLayerVisibilityShape);

const hostInitPayloadSchema = z
  .object({
    locale: z.enum(['zh-CN', 'en-US']).optional(),
    theme: themeIdSchema.optional(),
    interactive: z.boolean().optional(),
    emitHover: z.boolean().optional(),
  })
  .default({});

const mapGeneratePayloadSchema = z.object({
  geography: geographySchema.optional(),
  seed: z.string().min(1).max(256),
  params: z
    .object({
      template: continentTemplateSchema.optional(),
      cellCount: z.number().int().min(100).max(50_000).optional(),
      seaLevel: finiteNumber.min(0).max(1).optional(),
      hydrologyModel: z.enum(['classic', 'relief']).optional(),
      roughness: finiteNumber.min(0).max(1).optional(),
      moisture: finiteNumber.min(0).max(1).optional(),
      realmCount: z.number().int().min(0).max(32).optional(),
      settlementDensity: finiteNumber.min(0).max(1).optional(),
    })
    .optional(),
});

const mapGetDocumentPayloadSchema = z
  .object({
    format: z.enum(['object', 'json']).optional(),
  })
  .default({});

const viewFocusEntityPayloadSchema = z.object({
  layer: entityLayerSchema,
  entityId: z.string().min(1).max(256),
  zoom: finiteNumber.positive().max(64).optional(),
  highlight: z.boolean().optional(),
  animate: z.boolean().optional(),
});

const viewHighlightEntitiesPayloadSchema = z.object({
  items: z
    .array(
      z.object({
        layer: entityLayerSchema,
        entityId: z.string().min(1).max(256),
        style: z
          .object({
            color: z.string().max(64).optional(),
          })
          .optional(),
      }),
    )
    .max(500),
  clearOthers: z.boolean().optional(),
});

const viewSetViewportPayloadSchema = z.object({
  center: vec2Schema.optional(),
  zoom: finiteNumber.positive().max(64).optional(),
  fitAll: z.boolean().optional(),
  animate: z.boolean().optional(),
});

const viewSetLayersPayloadSchema = z.object({
  visibility: partialLayerVisibilitySchema,
});

const viewSetThemePayloadSchema = z.object({
  themeId: themeIdSchema,
});

const exportSnapshotPayloadSchema = z.object({
  format: z.enum(['png', 'svg', 'geojson']),
  options: z.record(z.string(), z.unknown()).optional(),
});

const timelineSnapshotPayloadSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  label: z.string().min(1).max(200),
  era: z.string().max(128).optional(),
  description: z.string().max(2000).optional(),
});

const timelineSwitchPayloadSchema = z.object({
  snapshotId: z.string().min(1).max(128),
});

const timelineListPayloadSchema = z.record(z.string(), z.unknown()).default({});

const overlayClearPayloadSchema = z
  .object({
    namespace: z.string().min(1).max(128).optional(),
  })
  .default({});

export type CommandPayloadValidationResult<T extends WmsCommandType = WmsCommandType> =
  | { ok: true; payload: WmsCommandMap[T]; warnings: ValidationIssue[] }
  | {
      ok: false;
      code: WmsErrorCode;
      message: string;
      details?: unknown;
      warnings: ValidationIssue[];
    };

function formatZodError(error: z.ZodError): ValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.join('.') || '$',
    code: issue.code,
    message: issue.message,
    severity: 'error',
  }));
}

/**
 * Sanitizes against prototype pollution and validates an inbound command payload
 * before handing it off to `HostBridgeHandlers`.
 */
export function validateCommandPayload<T extends WmsCommandType>(
  type: T,
  rawPayload: unknown,
): CommandPayloadValidationResult<T> {
  const warnings: ValidationIssue[] = [];
  if(type==='atlas:load'){
    // A browser Blob is opaque to the JSON sanitizer. Extract only these
    // primitives. The archive reader validates every document independently.
    if(isObjectRecord(rawPayload)&&typeof Blob!=='undefined'&&rawPayload.archive instanceof Blob&&
      rawPayload.archive.size>=22&&rawPayload.archive.size<=128*1024*1024&&
      (rawPayload.nodeId===undefined||typeof rawPayload.nodeId==='string'&&rawPayload.nodeId.length<=256)){
      return {ok:true,payload:{archive:rawPayload.archive,nodeId:rawPayload.nodeId} as WmsCommandMap[T],warnings};
    }
    return {ok:false,code:WMS_ERROR_CODES.INVALID_DOCUMENT,message:'请传入有效的图册工程包',warnings};
  }
  const sanitized = sanitizeUnsafeObject(rawPayload);
  if (sanitized.strippedPaths.length > 0) {
    warnings.push({
      path: sanitized.strippedPaths.join(', '),
      code: 'PROTOTYPE_POLLUTION_STRIPPED',
      severity: 'warning',
      message: `已剥离入站指令中的潜在原型链污染键（${sanitized.strippedPaths.join(', ')}）。`,
    });
  }
  const value = sanitized.value;

  if (type === 'map:load') {
    if (!isObjectRecord(value) || !('document' in value)) {
      return {
        ok: false,
        code: WMS_ERROR_CODES.INVALID_DOCUMENT,
        message: 'map:load 指令缺少必需的 document 字段。',
        warnings,
      };
    }
    const docCheck = validateDocument(value.document);
    warnings.push(...docCheck.warnings);
    if (!docCheck.ok) {
      return {
        ok: false,
        code: WMS_ERROR_CODES.INVALID_DOCUMENT,
        message: `地图文档校验失败：${docCheck.errors[0]?.message ?? '结构不合法'}`,
        details: docCheck.errors,
        warnings,
      };
    }
    return {
      ok: true,
      payload: { document: docCheck.document } as WmsCommandMap[T],
      warnings,
    };
  }

  if (type === 'world:mutate') {
    if (!isObjectRecord(value) || !('mutation' in value)) {
      return {
        ok: false,
        code: WMS_ERROR_CODES.INVALID_MUTATION,
        message: 'world:mutate 指令缺少必需的 mutation 字段。',
        warnings,
      };
    }
    const metaCheck = z
      .object({
        summary: z.string().max(500).optional(),
        era: z.string().max(128).optional(),
        actor: z.string().max(128).optional(),
        recordLog: z.boolean().optional(),
      })
      .safeParse(value);
    if (!metaCheck.success) {
      return {
        ok: false,
        code: WMS_ERROR_CODES.INVALID_MUTATION,
        message: 'world:mutate 元数据字段校验失败。',
        details: formatZodError(metaCheck.error),
        warnings,
      };
    }
    const mutCheck = validateWorldMutation(value.mutation);
    warnings.push(...mutCheck.warnings);
    if (!mutCheck.ok) {
      return {
        ok: false,
        code: WMS_ERROR_CODES.INVALID_MUTATION,
        message: `活地图变更指令校验失败：${mutCheck.errors[0]?.message ?? '格式不合法'}`,
        details: mutCheck.errors,
        warnings,
      };
    }
    return {
      ok: true,
      payload: {
        mutation: mutCheck.mutation,
        ...metaCheck.data,
      } as WmsCommandMap[T],
      warnings,
    };
  }

  if (type === 'overlay:setPins') {
    if (!isObjectRecord(value)) {
      return {
        ok: false,
        code: WMS_ERROR_CODES.INVALID_OVERLAY_PINS,
        message: 'overlay:setPins 载荷必须为对象。',
        warnings,
      };
    }
    const headerCheck = z
      .object({
        namespace: z.string().min(1).max(128),
        replace: z.boolean().optional(),
        pins: z.array(z.unknown()).max(1000),
      })
      .safeParse(value);
    if (!headerCheck.success) {
      return {
        ok: false,
        code: WMS_ERROR_CODES.INVALID_OVERLAY_PINS,
        message: 'overlay:setPins 缺少合法的 namespace 或 pins 数组。',
        details: formatZodError(headerCheck.error),
        warnings,
      };
    }
    const validatedPins: TransientOverlayPin[] = [];
    for (let i = 0; i < headerCheck.data.pins.length; i += 1) {
      const rawPin = headerCheck.data.pins[i];
      const normalizedPinInput =
        isObjectRecord(rawPin) && rawPin.namespace === undefined
          ? { ...rawPin, namespace: headerCheck.data.namespace }
          : rawPin;
      const pinCheck = validateOverlayPin(normalizedPinInput);
      warnings.push(...pinCheck.warnings);
      if (!pinCheck.ok) {
        return {
          ok: false,
          code: WMS_ERROR_CODES.INVALID_OVERLAY_PINS,
          message: `临时棋子 pins[${i}] 校验失败：${pinCheck.errors[0]?.message ?? '结构不合法'}`,
          details: pinCheck.errors.map((issue) => ({
            ...issue,
            path: `pins[${i}].${issue.path}`,
          })),
          warnings,
        };
      }
      validatedPins.push(pinCheck.pin);
    }
    return {
      ok: true,
      payload: {
        namespace: headerCheck.data.namespace,
        pins: validatedPins,
        replace: headerCheck.data.replace,
      } as WmsCommandMap[T],
      warnings,
    };
  }

  const schemaMap: Partial<Record<WmsCommandType, z.ZodTypeAny>> = {
    'host:init': hostInitPayloadSchema,
    'map:generate': mapGeneratePayloadSchema,
    'city:plan': planCommandSchema,
    'aviation:plan': aviationSchema,
    'atlas:export': z.object({mode:z.enum(['personal','share']).optional()}).strict(),
    'atlas:navigate': z.object({nodeId:z.string().min(1).max(256)}).strict(),
    'atlas:history': z.object({planId:z.string().min(1).max(80),direction:z.enum(['undo','redo']),
      expectedRevision:z.number().int().nonnegative().optional()}).strict(),
    'map:getDocument': mapGetDocumentPayloadSchema,
    'view:focusEntity': viewFocusEntityPayloadSchema,
    'view:highlightEntities': viewHighlightEntitiesPayloadSchema,
    'view:setViewport': viewSetViewportPayloadSchema,
    'view:setLayers': viewSetLayersPayloadSchema,
    'view:setTheme': viewSetThemePayloadSchema,
    'export:snapshot': exportSnapshotPayloadSchema,
    'timeline:snapshot': timelineSnapshotPayloadSchema,
    'timeline:switch': timelineSwitchPayloadSchema,
    'timeline:list': timelineListPayloadSchema,
    'overlay:clear': overlayClearPayloadSchema,
  };

  const schema = schemaMap[type];
  if (!schema) {
    return {
      ok: false,
      code: WMS_ERROR_CODES.UNKNOWN_COMMAND,
      message: `未知指令类型：${String(type)}`,
      warnings,
    };
  }

  const parsed = schema.safeParse(value === undefined ? {} : value);
  if (!parsed.success) {
    return {
      ok: false,
      code: WMS_ERROR_CODES.INVALID_PAYLOAD,
      message: `指令 ${type} 参数校验失败：${parsed.error.issues[0]?.message ?? '格式不合法'}`,
      details: formatZodError(parsed.error),
      warnings,
    };
  }

  return {
    ok: true,
    payload: parsed.data as WmsCommandMap[T],
    warnings,
  };
}
