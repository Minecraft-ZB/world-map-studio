/**
 * World Map Studio — Pure-Browser BYOK Vision AI Client & Full-Auto Extraction Pipeline
 *
 * Pure TypeScript, zero React / third-party dependencies.
 *
 * Implements Shared Contract #88 ②:
 *  - Isolated localStorage BYOK config (`AI_VISION_STORAGE_KEY`), NEVER written to map docs / ZIP / logs
 *  - OpenAI-compatible & Google Gemini native multimodal request builders & tolerant response text extraction
 *  - Plain-language Chinese error classification (`auth` / `cors` / `rate_limit` / `model_unsupported` / `network` / `invalid_config` / `unknown`)
 *  - Lightweight 1×1 PNG vision connectivity probe (`testAiVisionConnection`)
 *  - SillyTavern Worldbook (`.json` / `.txt`) place-name extractor (`extractKnownPlacesFromWorldbookText`)
 *  - Full-auto concurrent extraction pipeline (`runAutoAiMapExtraction`):
 *      - `macro` mode: single 2800px ruled overview request
 *      - `hd-chunks` mode: Step 0 macro overview (`maxOutputEdge: 2800`) followed by concurrent
 *        1:1 native-pixel lossless grid chunks (`maxOutputEdge: undefined`) with exponential backoff retries,
 *        immediate per-chunk streaming callbacks, partial-error resilience, and clean AbortSignal cancellation.
 */

import { normalizeCityBlueprintSpec, type GeographySculptInput } from '../engine';
import {
  ALL_CITY_LANDMARK_CATEGORIES,
  ALL_CITY_LANDMARK_RING_HINTS,
  ALL_CITY_MORPHOLOGIES,
  ALL_CITY_PROSPERITY_TIERS,
  ALL_CITY_SCALE_TIERS,
  ALL_CITY_STACK_MODES,
  ALL_CITY_WALL_RING_COUNTS,
  ALL_CITY_WATER_FEATURE_MODES,
  type BBox,
  type CityBlueprintSpec,
  type CityMorphology,
  type CityProsperityTier,
  type CityScaleTier,
  type CityStackMode,
  type CityWallRingCount,
  type CityWaterFeatureMode,
  type SettlementKind,
} from '../schema';
import {
  DEFAULT_AI_DIRECT_MIME_TYPE,
  DEFAULT_AI_DIRECT_QUALITY,
  DEFAULT_AI_MAX_IMAGE_BYTES,
  blobToBase64DataUrl,
  buildAiExtractionPrompt,
  buildAiGeographyExtractionPrompt,
  buildAiRoadCompletionPrompt,
  parseAiGeographyExtractResponse,
  parseAiMapExtractResponse,
  planAiGeographySculptInput,
  planAiLosslessGridChunks,
  renderRuledReferenceImage,
  splitCropRectInto2x2SubChunks,
  type AiGeographyExtractPayload,
  type AiMapExtractPayload,
  type AiReferenceImageMimeType,
  type AiRoadPassSettlementSummary,
} from './aiMapExtract';

/* -------------------------------------------------------------------------- */
/* 1. Public Contract Constants & Types                                       */
/* -------------------------------------------------------------------------- */

export const AI_VISION_STORAGE_KEY = 'wms.byok.aiVisionConfig.v1';
export const AI_VISION_SESSION_STORAGE_KEY = 'wms.byok.aiVisionSessionSecret.v1';
export const AI_VISION_PROFILES_STORAGE_KEY = 'wms.byok.aiVisionProfiles.v1';
export const AI_VISION_PROFILES_SESSION_STORAGE_KEY = 'wms.byok.aiVisionProfilesSecret.v1';
export const MAX_SAVED_AI_VISION_PROFILES = 20;
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const AI_MACRO_MAX_OUTPUT_EDGE = 2800;
export const AI_ROAD_PASS_LABEL = '全图道路补全追踪';
export const AI_VISION_MAX_IMAGE_BYTES = DEFAULT_AI_MAX_IMAGE_BYTES;
export const AI_VISION_LARGE_UPLOAD_WARN_BYTES = 5 * 1024 * 1024;
export const AI_VISION_MAX_SUBCHUNK_SPLIT_DEPTH = 1;
export const MAX_WORLDBOOK_PLACES = 120;
export const MAX_CITY_PLANNER_WORLDBOOK_CHARS = 12_000;

export type AiVisionProviderKind = 'openai-compatible' | 'gemini';
export type AiAutoExtractionMode = 'macro' | 'hd-chunks';

export type AiVisionErrorKind =
  | 'auth'
  | 'cors'
  | 'rate_limit'
  | 'payload_too_large'
  | 'model_unsupported'
  | 'network'
  | 'invalid_config'
  | 'unknown';

export interface AiVisionProviderConfig {
  provider: AiVisionProviderKind;
  baseUrl: string;
  apiKey: string;
  model: string;
  concurrency: number;
  /**
   * When true, opts in to persisting `apiKey` inside `localStorage` across browser sessions.
   * Defaults to `false`: API keys stay strictly inside `sessionStorage` (tab-scoped) while
   * non-secret settings (`provider`, `baseUrl`, `model`, `concurrency`) are stored in `localStorage`.
   */
  persistApiKey?: boolean;
}

export const DEFAULT_AI_VISION_CONFIG: AiVisionProviderConfig = {
  provider: 'openai-compatible',
  baseUrl: DEFAULT_OPENAI_BASE_URL,
  apiKey: '',
  model: 'gpt-4o',
  concurrency: 2,
};

export interface AiVisionStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface AiVisionHttpRequest<TBody = Record<string, unknown>> {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: TBody;
}

export interface OpenAiVisionRequestBody {
  model: string;
  temperature: number;
  messages: Array<{
    role: 'user';
    content: Array<
      | { type: 'text'; text: string }
      | { type: 'image_url'; image_url: { url: string; detail: 'high' } }
    >;
  }>;
}

export interface GeminiVisionRequestBody {
  contents: Array<{
    role: 'user';
    parts: Array<
      | { text: string }
      | { inline_data: { mime_type: string; data: string } }
    >;
  }>;
  generationConfig: {
    temperature: number;
  };
}

export interface TranslatedAiVisionError {
  errorKind: AiVisionErrorKind;
  message: string;
  retryable: boolean;
}

export interface AiVisionTestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  errorKind?: AiVisionErrorKind;
}

export interface TestAiVisionConnectionOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface SavedAiVisionProfile {
  id: string;
  name: string;
  config: AiVisionProviderConfig;
  updatedAt: number;
}

export interface AiVisionModelInfo {
  id: string;
  displayName?: string;
}

export interface AiVisionModelsHttpRequest {
  url: string;
  method: 'GET';
  headers: Record<string, string>;
}

export interface FetchAiVisionModelsOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface FetchAiVisionModelsResult {
  ok: boolean;
  models: AiVisionModelInfo[];
  latencyMs: number;
  message: string;
  errorKind?: AiVisionErrorKind;
}

export interface AiAutoExtractionProgress {
  phase: 'preparing' | 'macro' | 'chunks' | 'roads' | 'completed' | 'aborted' | 'error';
  completedSteps: number;
  totalSteps: number;
  activeChunkLabels: string[];
  failedChunks: number;
  retriedChunks: number;
  discoveredRealms: number;
  discoveredProvinces?: number;
  discoveredSettlements: number;
  discoveredRoutes: number;
  statusMessage: string;
  lastError?: string;
}

export interface AiAutoExtractionChunkResult {
  stepIndex: number;
  totalSteps: number;
  chunkLabel: string;
  isMacro: boolean;
  /** True when this step is the post-chunk global road-completion tracking pass. */
  isRoadPass?: boolean;
  /** Exact global world bounds covered by this chunk or sub-chunk. */
  chunkBounds?: BBox;
  /** Alias for `chunkBounds` matching `AiStepImageRenderRequest.worldBounds`. */
  worldBounds?: BBox;
  payload: AiMapExtractPayload;
  rawText: string;
  warnings: string[];
}

export interface AiStepImagePayload {
  dataUrl: string;
  base64: string;
  mimeType: string;
  /** Raw encoded binary image byte length (before Base64 expansion). */
  byteLength?: number;
}

export interface AiStepImageRenderRequest {
  stepIndex: number;
  totalSteps: number;
  chunkLabel: string;
  isMacro: boolean;
  /** True when rendering the macro reference image for the global road-completion tracking pass. */
  isRoadPass?: boolean;
  cropPixelRect: [number, number, number, number];
  worldBounds: BBox;
  /** `2800` for macro overview / road pass, `undefined` for strict 1:1 native-pixel lossless chunks. */
  maxOutputEdge?: number;
  /** Recommended direct-upload MIME type (`'image/jpeg'` by default for auto AI extraction). */
  mimeType?: AiReferenceImageMimeType;
  /** Initial encoding quality (`0.92` by default for JPEG). */
  quality?: number;
  /** Max encoded binary image bytes before quality step-down / 2×2 sub-chunk split (`4.5 MiB` default). */
  maxBytes?: number;
  /** Current sub-chunk split depth (`0` = primary chunk, `1` = 2×2 sub-chunk). */
  splitDepth?: number;
}

export type AiStepImageRenderer = (
  request: AiStepImageRenderRequest,
) => Promise<Blob | AiStepImagePayload | string>;

export interface RunAutoAiMapExtractionOptions {
  config: AiVisionProviderConfig;
  mode: AiAutoExtractionMode;
  sourceImage: CanvasImageSource;
  sourceWidth: number;
  sourceHeight: number;
  worldBounds: BBox;
  knownPlaces?: string[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onChunkResult?: (result: AiAutoExtractionChunkResult) => void;
  onProgress?: (progress: AiAutoExtractionProgress) => void;
  /**
   * Optional offline/test hook to bypass browser Canvas rendering.
   * When omitted in browser runtime, `renderRuledReferenceImage` + `blobToBase64DataUrl` are used directly.
   */
  imageRenderer?: AiStepImageRenderer;
  /** Optional override for exponential retry delays in ms (defaults to `[800, 2000]`). */
  retryDelaysMs?: readonly number[];
  /** Optional per-request timeout in ms (defaults to `120000`). */
  requestTimeoutMs?: number;
  /** Optional max encoded binary image bytes before 1:1 2×2 sub-chunk split (defaults to `4.5 MiB`). */
  maxImageBytes?: number;
  /** Maximum sub-chunk 2×2 split recursion depth (clamped `0..1`, defaults to `1`). */
  maxSubChunkSplitDepth?: number;
  /**
   * Whether to automatically append 1 global road-completion tracking pass after all `'hd-chunks'`
   * detail chunks finish when `>= 2` settlements were discovered (defaults to `true`).
   */
  enableRoadPass?: boolean;
}

export interface RunAutoAiMapExtractionSummary {
  status: 'completed' | 'aborted' | 'partial_error';
  completedSteps: number;
  totalSteps: number;
  failedSteps: number;
  discoveredRealms: number;
  discoveredProvinces?: number;
  discoveredSettlements: number;
  discoveredRoutes: number;
  errors: string[];
}

export interface WorldbookPlaceExtractionResult {
  places: string[];
  sourceFormat: 'sillytavern-worldbook' | 'json-array' | 'json-generic' | 'plain-text';
  entryCount: number;
}

export interface PlanCityBlueprintWithAiOptions {
  config: AiVisionProviderConfig;
  promptText: string;
  context?: {
    cityName?: string;
    settlementKind?: SettlementKind;
    preferredStackMode?: CityStackMode;
    preferredMorphology?: CityMorphology;
    preferredWallRings?: CityWallRingCount;
    preferredWaterFeatureMode?: CityWaterFeatureMode;
    preferredCityScale?: CityScaleTier;
    preferredProsperity?: CityProsperityTier;
    existingAnchorsSummary?: string[];
    worldbookExcerpt?: string;
  };
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface PlanCityBlueprintWithAiResult {
  ok: boolean;
  blueprint?: CityBlueprintSpec;
  latencyMs: number;
  message: string;
  errorKind?: AiVisionErrorKind;
}

/* -------------------------------------------------------------------------- */
/* 2. Internal Security, Timing & Validation Helpers                          */
/* -------------------------------------------------------------------------- */

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [800, 2000];
const DEFAULT_TEST_TIMEOUT_MS = 20_000;
const DEFAULT_STEP_TIMEOUT_MS = 120_000;

/**
 * Valid 68-byte 1×1 PNG used as an ultra-light multimodal probe in `testAiVisionConnection`
 * so text-only models immediately report `model_unsupported` while vision models return quickly.
 */
const TINY_PROBE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const TINY_PROBE_PNG_DATA_URL = `data:image/png;base64,${TINY_PROBE_PNG_BASE64}`;

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function normalizeConcurrency(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_AI_VISION_CONFIG.concurrency;
  const rounded = Math.round(numeric);
  if (rounded < 1) return 1;
  if (rounded > 3) return 3;
  return rounded;
}

function sanitizeConfigObject(raw: unknown): AiVisionProviderConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_AI_VISION_CONFIG };
  }
  const rec = raw as Record<string, unknown>;
  const provider: AiVisionProviderKind =
    rec.provider === 'gemini' ? 'gemini' : 'openai-compatible';

  const defaultBaseUrl =
    provider === 'gemini' ? DEFAULT_GEMINI_BASE_URL : DEFAULT_OPENAI_BASE_URL;
  const defaultModel = provider === 'gemini' ? 'gemini-2.5-flash' : DEFAULT_AI_VISION_CONFIG.model;

  const baseUrl =
    typeof rec.baseUrl === 'string' ? rec.baseUrl.trim() : defaultBaseUrl;
  const apiKey = typeof rec.apiKey === 'string' ? rec.apiKey.trim() : '';
  const model = typeof rec.model === 'string' ? rec.model.trim() : defaultModel;
  const concurrency = normalizeConcurrency(rec.concurrency);

  const clean: AiVisionProviderConfig = {
    provider,
    baseUrl,
    apiKey,
    model,
    concurrency,
  };
  if (rec.persistApiKey === true) {
    clean.persistApiKey = true;
  }
  return clean;
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname.trim().toLowerCase());
}

function validateEndpointUrlSecurity(
  rawUrl: string,
  hasApiKey: boolean,
  label: string,
  allowEmptyHint = '',
): string | null {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return `${label}格式无效，请填写以 https://（或本机 http://localhost）开头的完整接口地址${allowEmptyHint}。`;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    return `${label}格式无效，请填写以 https://（或本机 http://localhost）开头的完整接口地址${allowEmptyHint}。`;
  }
  if (parsed.protocol === 'http:' && hasApiKey && !isLoopbackHostname(parsed.hostname)) {
    return `为防止 API Key 明文泄漏，已阻止通过非加密 HTTP 向远端地址（${parsed.hostname}）发送密钥；请改用 https://（仅 localhost / 127.0.0.1 / [::1] 允许明文 http://）。`;
  }
  return null;
}

function validateAiVisionConfig(config: AiVisionProviderConfig | null | undefined): string | null {
  if (!config || typeof config !== 'object') {
    return '请先配置视觉 AI 接口信息（API Key、模型名称与 Base URL）。';
  }
  const apiKey = typeof config.apiKey === 'string' ? config.apiKey.trim() : '';
  if (!apiKey) {
    return '请先填写 API Key。';
  }
  const model = typeof config.model === 'string' ? config.model.trim() : '';
  if (!model) {
    return '请先填写支持看图的模型名称（如 gpt-4o 或 gemini-2.5-flash）。';
  }
  const provider: AiVisionProviderKind =
    config.provider === 'gemini' ? 'gemini' : 'openai-compatible';
  const rawBaseUrl = typeof config.baseUrl === 'string' ? config.baseUrl.trim() : '';

  if (provider === 'openai-compatible') {
    const urlErr = validateEndpointUrlSecurity(rawBaseUrl, true, 'Base URL');
    if (urlErr) return urlErr;
  } else if (rawBaseUrl) {
    const urlErr = validateEndpointUrlSecurity(
      rawBaseUrl,
      true,
      '自定义 Gemini 反代地址',
      '（或留空使用官方默认地址）',
    );
    if (urlErr) return urlErr;
  }

  return null;
}

function redactSecrets(text: string, knownKey?: string): string {
  let out = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, '[REDACTED]')
    .replace(/([?&](?:api_?key|key|token)=)[^&\s]+/gi, '$1[REDACTED]');

  const trimmedKey = knownKey?.trim() ?? '';
  if (trimmedKey.length >= 6 && out.includes(trimmedKey)) {
    out = out.split(trimmedKey).join('[REDACTED]');
  }
  return out;
}

function createAbortError(): Error {
  const err = new Error('Operation aborted');
  err.name = 'AbortError';
  return err;
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { name?: unknown };
  return rec.name === 'AbortError';
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createLinkedTimeoutSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): {
  signal: AbortSignal;
  didTimeout: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort();
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TEST_TIMEOUT_MS;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, safeTimeout);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

function stripDataUrlPrefix(raw: string): { base64: string; detectedMime?: string } {
  const trimmed = raw.trim();
  const match = /^data:([^;,]+);base64,(.*)$/is.exec(trimmed);
  if (match) {
    return {
      detectedMime: match[1].trim(),
      base64: match[2].trim(),
    };
  }
  return { base64: trimmed };
}

function normalizeNameKey(name: string): string {
  return name.trim().toLowerCase().replace(/[\s·\-—_]+/g, '');
}

/* -------------------------------------------------------------------------- */
/* 3. Isolated Local BYOK Storage (`sessionStorage` Default + Opt-In Local)   */
/* -------------------------------------------------------------------------- */

function isStorageLike(candidate: unknown): candidate is AiVisionStorageLike {
  if (!candidate || typeof candidate !== 'object') return false;
  const rec = candidate as Partial<AiVisionStorageLike>;
  return (
    typeof rec.getItem === 'function' &&
    typeof rec.setItem === 'function' &&
    typeof rec.removeItem === 'function'
  );
}

function resolveBrowserLocalStorage(): AiVisionStorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      const candidate = (globalThis as unknown as { localStorage?: unknown }).localStorage;
      if (isStorageLike(candidate)) return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

function resolveBrowserSessionStorage(): AiVisionStorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && 'sessionStorage' in globalThis) {
      const candidate = (globalThis as unknown as { sessionStorage?: unknown }).sessionStorage;
      if (isStorageLike(candidate)) return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * In-memory ephemeral secret store keyed by an injected custom `storage` object when
 * `sessionStorage` is unavailable (e.g., headless Node unit tests passing a single mock storage).
 * Keeps plaintext keys out of persisted storage unless `persistApiKey === true`.
 */
const ephemeralConfigKeyStore = new WeakMap<AiVisionStorageLike, string>();
const ephemeralProfileKeyStore = new WeakMap<AiVisionStorageLike, Map<string, string>>();

function readSessionApiKey(
  localTarget: AiVisionStorageLike | null,
  sessionTarget: AiVisionStorageLike | null,
): string {
  if (sessionTarget) {
    try {
      const raw = sessionTarget.getItem(AI_VISION_SESSION_STORAGE_KEY);
      if (raw) {
        try {
          const parsed: unknown = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).apiKey === 'string') {
            return ((parsed as Record<string, unknown>).apiKey as string).trim();
          }
        } catch {
          return raw.trim();
        }
      }
    } catch {
      // Ignore restricted sessionStorage errors
    }
  }
  if (localTarget) {
    return ephemeralConfigKeyStore.get(localTarget) ?? '';
  }
  return '';
}

function writeSessionApiKey(
  apiKey: string,
  localTarget: AiVisionStorageLike | null,
  sessionTarget: AiVisionStorageLike | null,
): void {
  const cleanKey = apiKey.trim();
  if (sessionTarget) {
    try {
      if (cleanKey) {
        sessionTarget.setItem(
          AI_VISION_SESSION_STORAGE_KEY,
          JSON.stringify({ apiKey: cleanKey }),
        );
      } else {
        sessionTarget.removeItem(AI_VISION_SESSION_STORAGE_KEY);
      }
    } catch {
      // Ignore restricted sessionStorage errors
    }
  }
  if (localTarget) {
    if (!sessionTarget && cleanKey) {
      ephemeralConfigKeyStore.set(localTarget, cleanKey);
    } else {
      ephemeralConfigKeyStore.delete(localTarget);
    }
  }
}

function clearSessionApiKey(
  localTarget: AiVisionStorageLike | null,
  sessionTarget: AiVisionStorageLike | null,
): void {
  if (sessionTarget) {
    try {
      sessionTarget.removeItem(AI_VISION_SESSION_STORAGE_KEY);
    } catch {
      // Ignore restricted sessionStorage errors
    }
  }
  if (localTarget) {
    ephemeralConfigKeyStore.delete(localTarget);
  }
}

function readSessionProfileKeys(
  localTarget: AiVisionStorageLike | null,
  sessionTarget: AiVisionStorageLike | null,
): Map<string, string> {
  const out = new Map<string, string>();
  if (sessionTarget) {
    try {
      const raw = sessionTarget.getItem(AI_VISION_PROFILES_SESSION_STORAGE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [id, val] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof val === 'string' && val.trim()) {
              out.set(id, val.trim());
            }
          }
        }
      }
    } catch {
      // Ignore restricted sessionStorage errors
    }
  }
  if (localTarget && out.size === 0) {
    const mem = ephemeralProfileKeyStore.get(localTarget);
    if (mem) {
      for (const [id, val] of mem.entries()) {
        out.set(id, val);
      }
    }
  }
  return out;
}

function writeSessionProfileKeys(
  keyMap: Map<string, string>,
  localTarget: AiVisionStorageLike | null,
  sessionTarget: AiVisionStorageLike | null,
): void {
  if (sessionTarget) {
    try {
      if (keyMap.size === 0) {
        sessionTarget.removeItem(AI_VISION_PROFILES_SESSION_STORAGE_KEY);
      } else {
        const obj: Record<string, string> = {};
        for (const [id, val] of keyMap.entries()) {
          if (val.trim()) obj[id] = val.trim();
        }
        sessionTarget.setItem(AI_VISION_PROFILES_SESSION_STORAGE_KEY, JSON.stringify(obj));
      }
    } catch {
      // Ignore restricted sessionStorage errors
    }
  }
  if (localTarget) {
    if (!sessionTarget && keyMap.size > 0) {
      ephemeralProfileKeyStore.set(localTarget, new Map(keyMap));
    } else {
      ephemeralProfileKeyStore.delete(localTarget);
    }
  }
}

/**
 * Loads BYOK vision API config from isolated browser storage (`AI_VISION_STORAGE_KEY`),
 * merging the tab-scoped `apiKey` from `sessionStorage` when not opted into persistent storage.
 * Gracefully degrades to `DEFAULT_AI_VISION_CONFIG` in headless / private / restricted environments.
 */
export function loadAiVisionConfig(
  storage?: AiVisionStorageLike | null,
  sessionStorageOverride?: AiVisionStorageLike | null,
): AiVisionProviderConfig {
  const localTarget = storage === undefined ? resolveBrowserLocalStorage() : storage;
  const sessionTarget =
    sessionStorageOverride !== undefined
      ? sessionStorageOverride
      : storage === undefined
        ? resolveBrowserSessionStorage()
        : null;

  let baseConfig: AiVisionProviderConfig | null = null;
  if (localTarget) {
    try {
      const raw = localTarget.getItem(AI_VISION_STORAGE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        baseConfig = sanitizeConfigObject(parsed);
      }
    } catch {
      baseConfig = null;
    }
  }

  const sessionKey = readSessionApiKey(localTarget, sessionTarget);
  if (!baseConfig) {
    if (!sessionKey) {
      return { ...DEFAULT_AI_VISION_CONFIG };
    }
    return { ...DEFAULT_AI_VISION_CONFIG, apiKey: sessionKey };
  }

  if (!baseConfig.apiKey && sessionKey) {
    return { ...baseConfig, apiKey: sessionKey };
  }
  return baseConfig;
}

/**
 * Persists BYOK vision API config strictly in isolated storage (`AI_VISION_STORAGE_KEY`),
 * clamping `concurrency` to `1..3`.
 *
 * Security default (`persistApiKey !== true`):
 *  - Scrubs `apiKey: ''` before saving non-secret fields to `localStorage`;
 *  - Stores `apiKey` strictly in `sessionStorage` (or an ephemeral in-memory map when an
 *    explicit single storage mock is injected without `sessionStorage`).
 * Opt-in (`persistApiKey === true`):
 *  - Persists `apiKey` alongside settings in `localStorage`.
 */
export function saveAiVisionConfig(
  config: AiVisionProviderConfig,
  storage?: AiVisionStorageLike | null,
  sessionStorageOverride?: AiVisionStorageLike | null,
): boolean {
  const sanitized = sanitizeConfigObject(config);
  const localTarget = storage === undefined ? resolveBrowserLocalStorage() : storage;
  const sessionTarget =
    sessionStorageOverride !== undefined
      ? sessionStorageOverride
      : storage === undefined
        ? resolveBrowserSessionStorage()
        : null;

  if (!localTarget) {
    if (sessionTarget && sanitized.persistApiKey !== true) {
      writeSessionApiKey(sanitized.apiKey, null, sessionTarget);
    }
    return false;
  }

  try {
    if (sanitized.persistApiKey === true) {
      localTarget.setItem(AI_VISION_STORAGE_KEY, JSON.stringify(sanitized));
      clearSessionApiKey(localTarget, sessionTarget);
    } else {
      const scrubbed: AiVisionProviderConfig = {
        provider: sanitized.provider,
        baseUrl: sanitized.baseUrl,
        apiKey: '',
        model: sanitized.model,
        concurrency: sanitized.concurrency,
      };
      localTarget.setItem(AI_VISION_STORAGE_KEY, JSON.stringify(scrubbed));
      writeSessionApiKey(sanitized.apiKey, localTarget, sessionTarget);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Clears the stored BYOK vision API config from both `localStorage` and `sessionStorage`
 * without throwing in restricted environments.
 */
export function clearAiVisionConfig(
  storage?: AiVisionStorageLike | null,
  sessionStorageOverride?: AiVisionStorageLike | null,
): boolean {
  const localTarget = storage === undefined ? resolveBrowserLocalStorage() : storage;
  const sessionTarget =
    sessionStorageOverride !== undefined
      ? sessionStorageOverride
      : storage === undefined
        ? resolveBrowserSessionStorage()
        : null;
  clearSessionApiKey(localTarget, sessionTarget);
  if (!localTarget) return false;
  try {
    localTarget.removeItem(AI_VISION_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

function sanitizeSavedProfile(raw: unknown): SavedAiVisionProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === 'string' ? rec.id.trim() : '';
  const name = typeof rec.name === 'string' ? rec.name.trim() : '';
  if (!id || !name) return null;
  const updatedAt =
    typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : Date.now();
  return {
    id: id.slice(0, 80),
    name: name.slice(0, 60),
    config: sanitizeConfigObject(rec.config),
    updatedAt,
  };
}

function persistSavedProfiles(
  profiles: SavedAiVisionProfile[],
  storage?: AiVisionStorageLike | null,
  sessionStorageOverride?: AiVisionStorageLike | null,
): void {
  const localTarget = storage === undefined ? resolveBrowserLocalStorage() : storage;
  const sessionTarget =
    sessionStorageOverride !== undefined
      ? sessionStorageOverride
      : storage === undefined
        ? resolveBrowserSessionStorage()
        : null;

  const sessionKeys = new Map<string, string>();
  const scrubbedProfiles: SavedAiVisionProfile[] = profiles.map((p) => {
    if (p.config.persistApiKey === true) {
      return p;
    }
    if (p.config.apiKey) {
      sessionKeys.set(p.id, p.config.apiKey);
    }
    return {
      ...p,
      config: {
        provider: p.config.provider,
        baseUrl: p.config.baseUrl,
        apiKey: '',
        model: p.config.model,
        concurrency: p.config.concurrency,
      },
    };
  });

  writeSessionProfileKeys(sessionKeys, localTarget, sessionTarget);

  if (!localTarget) return;
  try {
    localTarget.setItem(AI_VISION_PROFILES_STORAGE_KEY, JSON.stringify(scrubbedProfiles));
  } catch {
    // Ignore storage quota or restricted environment errors gracefully.
  }
}

/**
 * Loads user-saved BYOK vision API preset profiles strictly from isolated storage
 * (`AI_VISION_PROFILES_STORAGE_KEY`), merging tab-scoped session keys when present.
 * Never written to map documents, ZIP archives, or logs.
 */
export function loadSavedAiVisionProfiles(
  storage?: AiVisionStorageLike | null,
  sessionStorageOverride?: AiVisionStorageLike | null,
): SavedAiVisionProfile[] {
  const localTarget = storage === undefined ? resolveBrowserLocalStorage() : storage;
  const sessionTarget =
    sessionStorageOverride !== undefined
      ? sessionStorageOverride
      : storage === undefined
        ? resolveBrowserSessionStorage()
        : null;
  if (!localTarget) return [];
  try {
    const raw = localTarget.getItem(AI_VISION_PROFILES_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const sessionKeys = readSessionProfileKeys(localTarget, sessionTarget);
    const seenIds = new Set<string>();
    const out: SavedAiVisionProfile[] = [];
    for (const item of parsed) {
      const clean = sanitizeSavedProfile(item);
      if (!clean || seenIds.has(clean.id)) continue;
      seenIds.add(clean.id);
      if (!clean.config.apiKey) {
        const sKey = sessionKeys.get(clean.id);
        if (sKey) {
          clean.config = { ...clean.config, apiKey: sKey };
        }
      }
      out.push(clean);
      if (out.length >= MAX_SAVED_AI_VISION_PROFILES) break;
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Saves or updates a named BYOK vision API preset profile in isolated storage.
 * Scrubs `apiKey` from `localStorage` into `sessionStorage` unless `config.persistApiKey === true`.
 * Returns the updated profile list sorted by most recently updated first.
 */
export function saveAiVisionProfile(
  input: { id?: string; name: string; config: AiVisionProviderConfig },
  storage?: AiVisionStorageLike | null,
  sessionStorageOverride?: AiVisionStorageLike | null,
): SavedAiVisionProfile[] {
  const existing = loadSavedAiVisionProfiles(storage, sessionStorageOverride);
  const cleanName = input.name.trim().slice(0, 60);
  if (!cleanName) return existing;

  const normalizedName = normalizeNameKey(cleanName);
  const cleanId = input.id?.trim() || '';
  const matchIdx = existing.findIndex(
    (item) => (cleanId && item.id === cleanId) || normalizeNameKey(item.name) === normalizedName,
  );

  const now = Date.now();
  const profileId =
    matchIdx >= 0
      ? existing[matchIdx].id
      : cleanId || `profile_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

  const nextProfile: SavedAiVisionProfile = {
    id: profileId,
    name: cleanName,
    config: sanitizeConfigObject(input.config),
    updatedAt: now,
  };

  const remaining = existing.filter((_, idx) => idx !== matchIdx);
  const nextList = [nextProfile, ...remaining].slice(0, MAX_SAVED_AI_VISION_PROFILES);
  persistSavedProfiles(nextList, storage, sessionStorageOverride);
  return nextList;
}

/**
 * Deletes a saved BYOK vision API preset profile by ID from isolated storage.
 */
export function deleteSavedAiVisionProfile(
  profileId: string,
  storage?: AiVisionStorageLike | null,
  sessionStorageOverride?: AiVisionStorageLike | null,
): SavedAiVisionProfile[] {
  const existing = loadSavedAiVisionProfiles(storage, sessionStorageOverride);
  const targetId = profileId.trim();
  if (!targetId) return existing;
  const nextList = existing.filter((item) => item.id !== targetId);
  persistSavedProfiles(nextList, storage, sessionStorageOverride);
  return nextList;
}

/**
 * Clears all saved BYOK vision API preset profiles from `localStorage` and `sessionStorage`.
 */
export function clearAllSavedAiVisionProfiles(
  storage?: AiVisionStorageLike | null,
  sessionStorageOverride?: AiVisionStorageLike | null,
): boolean {
  const localTarget = storage === undefined ? resolveBrowserLocalStorage() : storage;
  const sessionTarget =
    sessionStorageOverride !== undefined
      ? sessionStorageOverride
      : storage === undefined
        ? resolveBrowserSessionStorage()
        : null;
  writeSessionProfileKeys(new Map(), localTarget, sessionTarget);
  if (!localTarget) return false;
  try {
    localTarget.removeItem(AI_VISION_PROFILES_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* 4. OpenAI-Compatible & Google Gemini Native Request Builders & Parsers     */
/* -------------------------------------------------------------------------- */

function normalizeOpenAiCompletionsUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim() || DEFAULT_OPENAI_BASE_URL;
  const queryIdx = trimmed.indexOf('?');
  const pathPart = queryIdx >= 0 ? trimmed.slice(0, queryIdx) : trimmed;
  const queryPart = queryIdx >= 0 ? trimmed.slice(queryIdx) : '';
  const cleanPath = pathPart.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(cleanPath)) {
    return `${cleanPath}${queryPart}`;
  }
  return `${cleanPath}/chat/completions${queryPart}`;
}

function normalizeGeminiGenerateContentUrl(rawBaseUrl: string, rawModel: string): string {
  const trimmedBase = rawBaseUrl.trim() || DEFAULT_GEMINI_BASE_URL;
  const queryIdx = trimmedBase.indexOf('?');
  const pathPart = queryIdx >= 0 ? trimmedBase.slice(0, queryIdx) : trimmedBase;
  const queryPart = queryIdx >= 0 ? trimmedBase.slice(queryIdx) : '';
  const cleanPath = pathPart.replace(/\/+$/, '');

  if (/:generateContent$/i.test(cleanPath)) {
    return `${cleanPath}${queryPart}`;
  }

  const cleanModel = rawModel.trim().replace(/^models\//i, '') || 'gemini-2.5-flash';
  const encodedModel = encodeURIComponent(cleanModel);

  if (/\/models$/i.test(cleanPath)) {
    return `${cleanPath}/${encodedModel}:generateContent${queryPart}`;
  }
  return `${cleanPath}/models/${encodedModel}:generateContent${queryPart}`;
}

/**
 * Builds an OpenAI-compatible Chat Completions multimodal vision HTTP request.
 * Normalizes `baseUrl` without duplicating `/chat/completions` and passes the key via `Authorization: Bearer`.
 */
export function buildOpenAiVisionRequest(
  config: AiVisionProviderConfig,
  imageDataUrl: string,
  prompt: string,
): AiVisionHttpRequest<OpenAiVisionRequestBody> {
  const url = normalizeOpenAiCompletionsUrl(config.baseUrl);
  const apiKey = config.apiKey.trim();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const trimmedImg = imageDataUrl.trim();
  const normalizedImageUrl =
    /^data:|^https?:\/\//i.test(trimmedImg)
      ? trimmedImg
      : `data:image/png;base64,${trimmedImg}`;

  return {
    url,
    method: 'POST',
    headers,
    body: {
      model: config.model.trim() || DEFAULT_AI_VISION_CONFIG.model,
      temperature: 0.1,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            {
              type: 'image_url',
              image_url: {
                url: normalizedImageUrl,
                detail: 'high',
              },
            },
          ],
        },
      ],
    },
  };
}

/**
 * Builds a Google Gemini native `generateContent` multimodal vision HTTP request.
 * Always passes the API key via `x-goog-api-key` header (never in the URL query string).
 */
export function buildGeminiVisionRequest(
  config: AiVisionProviderConfig,
  imageBase64: string,
  mimeType: string,
  prompt: string,
): AiVisionHttpRequest<GeminiVisionRequestBody> {
  const url = normalizeGeminiGenerateContentUrl(config.baseUrl, config.model);
  const apiKey = config.apiKey.trim();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers['x-goog-api-key'] = apiKey;
  }

  const stripped = stripDataUrlPrefix(imageBase64);
  const resolvedMime = mimeType.trim() || stripped.detectedMime || 'image/png';

  return {
    url,
    method: 'POST',
    headers,
    body: {
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            {
              inline_data: {
                mime_type: resolvedMime,
                data: stripped.base64,
              },
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.1,
      },
    },
  };
}

function extractOpenAiText(json: unknown): string {
  if (!json || typeof json !== 'object') return '';
  const root = json as Record<string, unknown>;

  if (Array.isArray(root.choices) && root.choices.length > 0) {
    const first = root.choices[0] as Record<string, unknown> | null;
    if (first && typeof first === 'object') {
      const msg = first.message as Record<string, unknown> | null | undefined;
      if (msg && typeof msg === 'object') {
        const content = msg.content;
        if (typeof content === 'string') return content;
        if (Array.isArray(content)) {
          const pieces: string[] = [];
          for (const part of content) {
            if (typeof part === 'string') {
              pieces.push(part);
            } else if (part && typeof part === 'object') {
              const partRec = part as Record<string, unknown>;
              if (typeof partRec.text === 'string') {
                pieces.push(partRec.text);
              } else if (typeof partRec.content === 'string') {
                pieces.push(partRec.content);
              }
            }
          }
          if (pieces.length > 0) return pieces.join('\n');
        }
      }
      if (typeof first.text === 'string') return first.text;
    }
  }

  if (typeof root.output_text === 'string') return root.output_text;

  // Fallback for proxies exposing `{ message: { content } }`
  const directMsg = root.message as Record<string, unknown> | null | undefined;
  if (directMsg && typeof directMsg === 'object' && typeof directMsg.content === 'string') {
    return directMsg.content;
  }

  return '';
}

function extractGeminiText(json: unknown): string {
  if (!json || typeof json !== 'object') return '';
  const root = json as Record<string, unknown>;
  if (!Array.isArray(root.candidates) || root.candidates.length === 0) return '';

  for (const candidate of root.candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const content = (candidate as Record<string, unknown>).content as
      | Record<string, unknown>
      | undefined;
    if (!content || typeof content !== 'object' || !Array.isArray(content.parts)) continue;

    const normalParts: string[] = [];
    const allParts: string[] = [];
    for (const part of content.parts) {
      if (!part || typeof part !== 'object') continue;
      const partRec = part as Record<string, unknown>;
      if (typeof partRec.text === 'string') {
        allParts.push(partRec.text);
        if (partRec.thought !== true) {
          normalParts.push(partRec.text);
        }
      }
    }
    if (normalParts.length > 0) return normalParts.join('\n');
    if (allParts.length > 0) return allParts.join('\n');
  }

  return '';
}

/**
 * Fault-tolerantly extracts plain text from OpenAI-compatible (string or content-part array)
 * or Google Gemini (`candidates[0].content.parts[].text`) JSON responses.
 */
export function extractAiVisionResponseText(
  provider: AiVisionProviderKind,
  responseJson: unknown,
): string {
  if (provider === 'gemini') {
    return extractGeminiText(responseJson) || extractOpenAiText(responseJson);
  }
  return extractOpenAiText(responseJson) || extractGeminiText(responseJson);
}

function detectGeminiBlockReason(responseJson: unknown): string | null {
  if (!responseJson || typeof responseJson !== 'object') return null;
  const root = responseJson as Record<string, unknown>;
  const feedback = root.promptFeedback as Record<string, unknown> | undefined;
  if (feedback && typeof feedback.blockReason === 'string' && feedback.blockReason) {
    return feedback.blockReason;
  }
  if (Array.isArray(root.candidates) && root.candidates.length > 0) {
    const first = root.candidates[0] as Record<string, unknown> | undefined;
    if (first && typeof first.finishReason === 'string') {
      const reason = first.finishReason.toUpperCase();
      if (reason === 'SAFETY' || reason === 'RECITATION' || reason === 'PROHIBITED_CONTENT') {
        return reason;
      }
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* 5. Plain-Language Error Translation & Connection Test                      */
/* -------------------------------------------------------------------------- */

function extractErrorMessageFromBody(responseBody?: string): string {
  if (!responseBody) return '';
  const trimmed = responseBody.trim();
  if (!trimmed) return '';
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') {
      const root = parsed as Record<string, unknown>;
      const nestedErr = root.error;
      if (typeof nestedErr === 'string') return nestedErr;
      if (nestedErr && typeof nestedErr === 'object') {
        const errRec = nestedErr as Record<string, unknown>;
        const parts = [errRec.message, errRec.code, errRec.status, errRec.type]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
        if (parts.length > 0) return parts.join(' ');
      }
      if (typeof root.message === 'string') return root.message;
      if (typeof root.detail === 'string') return root.detail;
    }
  } catch {
    // Plain text / HTML error body
  }
  return trimmed.slice(0, 400);
}

export interface TranslateAiVisionErrorContext {
  /** Optional single-image binary or upload payload size in bytes for diagnosing gateway 413 drops. */
  payloadBytes?: number;
}

/**
 * Translates technical HTTP / Fetch / Provider errors into plain Chinese user messages
 * with accurate `errorKind` classification and retryability flags.
 */
export function translateAiVisionError(
  err: unknown,
  status?: number,
  responseBody?: string,
  context?: TranslateAiVisionErrorContext,
): TranslatedAiVisionError {
  const errMsg =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : err && typeof err === 'object' && typeof (err as Record<string, unknown>).message === 'string'
          ? String((err as Record<string, unknown>).message)
          : '';
  const errName =
    err && typeof err === 'object' && typeof (err as Record<string, unknown>).name === 'string'
      ? String((err as Record<string, unknown>).name)
      : '';
  const bodyMsg = extractErrorMessageFromBody(responseBody);
  const combined = `${errName} ${errMsg} ${bodyMsg} ${responseBody ?? ''}`.toLowerCase();

  // 1. Auth / permission errors (401, 403, or Gemini 400 API_KEY_INVALID)
  if (
    status === 401 ||
    status === 403 ||
    /\b(?:api_key_invalid|invalid_api_key|incorrect api key|api key not valid|unauthorized|permission_denied)\b/i.test(
      combined,
    )
  ) {
    return {
      errorKind: 'auth',
      message: 'API Key 无效、过期或没有该模型权限，请检查 Key 是否复制完整。',
      retryable: false,
    };
  }

  // 2. Payload / attachment too large (HTTP 413 / inline attachment limit)
  if (
    status === 413 ||
    /\b(?:payload[_\s-]*too[_\s-]*large|request[_\s-]*entity[_\s-]*too[_\s-]*large|file[_\s-]*too[_\s-]*large|entity[_\s-]*too[_\s-]*large|body[_\s-]*too[_\s-]*large)\b|attachment\s+size[\s\S]{0,60}exceeds|exceeds\s+(?:the\s+)?(?:inline|max|maximum|file|payload|body|request)\s*(?:size\s*)?limit|request\s+body\s+too\s+large/i.test(
      combined,
    )
  ) {
    return {
      errorKind: 'payload_too_large',
      message:
        '单张图片体积超出接口或网关上限（HTTP 413）：已自动尝试拆分为更小的 1:1 原像素子块重试；若仍超限请换用允许更大图片附件的中转或官方接口。',
      retryable: false,
    };
  }

  // 3. Rate limit / quota exhausted (429)
  if (
    status === 429 ||
    /\b(?:rate_limit|rate limit|too many requests|insufficient_quota|quota exceeded|resource_exhausted)\b/i.test(
      combined,
    )
  ) {
    return {
      errorKind: 'rate_limit',
      message: '触发接口限流或余额不足，请稍后重试或调低并发数。',
      retryable: true,
    };
  }

  // 4. Model does not support vision / image input (typically 400/422, or unsupported model name)
  if (
    /does not support image|doesn'?t support image|not support image|unsupported.*image|image_url|inline_data|multimodal|does not support vision|vision.*not supported|not a vision model|image input|cannot read image|invalid content type/i.test(
      combined,
    )
  ) {
    return {
      errorKind: 'model_unsupported',
      message:
        '当前所选模型不支持看图，请改用支持视觉的多模态模型（如 gpt-4o / gemini-2.5-flash）。',
      retryable: false,
    };
  }

  if (
    (status === 404 || status === 400) &&
    /\bmodel\b.*\b(?:not found|does not exist|not supported|invalid)\b/i.test(combined)
  ) {
    return {
      errorKind: 'model_unsupported',
      message:
        '当前接口找不到该模型或不支持该模型名称，请检查模型名是否拼写正确（如 gpt-4o / gemini-2.5-flash）。',
      retryable: false,
    };
  }

  // 5. Server transient errors (5xx) -> retryable network/service error
  if (typeof status === 'number' && status >= 500 && status < 600) {
    return {
      errorKind: 'network',
      message: `模型服务端暂时异常（HTTP ${status}），请稍后重试。`,
      retryable: true,
    };
  }

  // 6. Explicit timeout / abort / socket disconnect -> network error
  if (
    errName === 'TimeoutError' ||
    /\b(?:timed out|timeout|etimedout|econnreset|econnrefused|enotfound|ehostunreach|socket hang up|err_connection|err_internet_disconnected|offline)\b/i.test(
      combined,
    )
  ) {
    return {
      errorKind: 'network',
      message: '请求超时或网络连接中断，请检查网络与代理设置后重试。',
      retryable: true,
    };
  }

  // 7. Browser CORS block or gateway oversized-body drop (`TypeError: Failed to fetch` / `Load failed`)
  const isBrowserOffline =
    typeof navigator !== 'undefined' &&
    typeof navigator.onLine === 'boolean' &&
    navigator.onLine === false;

  const isFetchTypeError =
    err instanceof TypeError &&
    /failed to fetch|load failed|fetch failed|networkerror when attempting to fetch/i.test(errMsg);

  if (
    !isBrowserOffline &&
    (/\b(?:cors|cross-origin|access-control-allow-origin)\b/i.test(combined) ||
      isFetchTypeError ||
      /failed to fetch/i.test(errMsg))
  ) {
    const payloadBytes = context?.payloadBytes ?? 0;
    if (payloadBytes > AI_VISION_LARGE_UPLOAD_WARN_BYTES) {
      const mib = (payloadBytes / (1024 * 1024)).toFixed(2);
      return {
        errorKind: 'cors',
        message: `浏览器直连中断（本次上传载荷约 ${mib} MiB，超过 5 MiB）：很可能是网关直接拒收超大请求体（HTTP 413 且未附带 CORS 响应头），也可能是接口地址不可达或未开启跨域（CORS）。`,
        retryable: false,
      };
    }
    return {
      errorKind: 'cors',
      message:
        '浏览器直连被跨域（CORS）拦截或地址无法访问：请检查 Base URL 是否正确，或确认该中转站已开启浏览器 CORS 允许跨域。',
      retryable: false,
    };
  }

  if (isBrowserOffline || errName === 'AbortError' || /\bnetwork\b/i.test(combined)) {
    return {
      errorKind: 'network',
      message: '网络连接断开或请求被中断，请检查网络连接后重试。',
      retryable: true,
    };
  }

  // 7. Generic HTTP 404 (likely wrong Base URL path)
  if (status === 404) {
    return {
      errorKind: 'unknown',
      message: '接口路径不存在（HTTP 404），请检查 Base URL 是否填写正确。',
      retryable: false,
    };
  }

  // 8. Fallback sanitized error
  const rawDetail = redactSecrets(bodyMsg || errMsg).replace(/\s+/g, ' ').trim();
  const shortDetail = rawDetail.length > 140 ? `${rawDetail.slice(0, 140)}…` : rawDetail;
  const statusTag = typeof status === 'number' && status > 0 ? `（HTTP ${status}）` : '';

  return {
    errorKind: 'unknown',
    message: shortDetail ? `接口请求失败${statusTag}：${shortDetail}` : `接口请求失败${statusTag}，请稍后重试。`,
    retryable: false,
  };
}

/**
 * Validates BYOK configuration and sends a lightweight 1×1 PNG vision probe
 * to verify API key, CORS reachability, and model vision capability, returning latency & plain-language feedback.
 */
export async function testAiVisionConnection(
  config: AiVisionProviderConfig,
  opts?: TestAiVisionConnectionOptions,
): Promise<AiVisionTestResult> {
  const sanitized = sanitizeConfigObject(config);
  const validationError = validateAiVisionConfig(sanitized);
  if (validationError) {
    return {
      ok: false,
      latencyMs: 0,
      message: validationError,
      errorKind: 'invalid_config',
    };
  }

  if (opts?.signal?.aborted) {
    return {
      ok: false,
      latencyMs: 0,
      message: '连接测试已取消。',
      errorKind: 'network',
    };
  }

  const fetchFn =
    opts?.fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchFn) {
    return {
      ok: false,
      latencyMs: 0,
      message: '当前运行环境不支持 fetch 网络请求。',
      errorKind: 'network',
    };
  }

  const probePrompt = '请回复 OK（仅用于检测视觉接口连通性）。';
  const req =
    sanitized.provider === 'gemini'
      ? buildGeminiVisionRequest(sanitized, TINY_PROBE_PNG_BASE64, 'image/png', probePrompt)
      : buildOpenAiVisionRequest(sanitized, TINY_PROBE_PNG_DATA_URL, probePrompt);

  const startedAt = nowMs();
  const linked = createLinkedTimeoutSignal(
    opts?.signal,
    opts?.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
  );

  try {
    const response = await fetchFn(req.url, {
      method: req.method,
      headers: req.headers,
      body: JSON.stringify(req.body),
      signal: linked.signal,
    });
    const latencyMs = Math.max(0, Math.round(nowMs() - startedAt));

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      const translated = translateAiVisionError(null, response.status, bodyText);
      return {
        ok: false,
        latencyMs,
        message: redactSecrets(translated.message, sanitized.apiKey),
        errorKind: translated.errorKind,
      };
    }

    let parsedJson: unknown;
    try {
      parsedJson = await response.json();
    } catch {
      return {
        ok: false,
        latencyMs,
        message: '接口返回了非 JSON 内容（可能填写了网页地址而非 API 端点），请检查 Base URL。',
        errorKind: 'unknown',
      };
    }

    const extracted = extractAiVisionResponseText(sanitized.provider, parsedJson);
    const hasExpectedEnvelope =
      parsedJson !== null &&
      typeof parsedJson === 'object' &&
      (Array.isArray((parsedJson as Record<string, unknown>).choices) ||
        Array.isArray((parsedJson as Record<string, unknown>).candidates) ||
        typeof (parsedJson as Record<string, unknown>).output_text === 'string');

    if (!extracted.trim() && !hasExpectedEnvelope) {
      return {
        ok: false,
        latencyMs,
        message: '接口响应缺少模型输出字段，请确认协议类型（OpenAI 兼容 / Gemini 原生）与 Base URL 匹配。',
        errorKind: 'unknown',
      };
    }

    return {
      ok: true,
      latencyMs,
      message: `连接成功！模型「${sanitized.model}」支持看图（响应耗时 ${latencyMs} ms）。`,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(nowMs() - startedAt));
    if (opts?.signal?.aborted) {
      return {
        ok: false,
        latencyMs,
        message: '连接测试已取消。',
        errorKind: 'network',
      };
    }
    if (linked.didTimeout()) {
      return {
        ok: false,
        latencyMs,
        message: '连接测试超时，请检查网络、代理或 Base URL 是否可访问。',
        errorKind: 'network',
      };
    }
    const translated = translateAiVisionError(err);
    return {
      ok: false,
      latencyMs,
      message: redactSecrets(translated.message, sanitized.apiKey),
      errorKind: translated.errorKind,
    };
  } finally {
    linked.cleanup();
  }
}

function normalizeOpenAiModelsUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim() || DEFAULT_OPENAI_BASE_URL;
  const queryIdx = trimmed.indexOf('?');
  const pathPart = queryIdx >= 0 ? trimmed.slice(0, queryIdx) : trimmed;
  const queryPart = queryIdx >= 0 ? trimmed.slice(queryIdx) : '';
  const cleanPath = pathPart
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '');
  if (/\/models$/i.test(cleanPath)) {
    return `${cleanPath}${queryPart}`;
  }
  return `${cleanPath}/models${queryPart}`;
}

function normalizeGeminiModelsUrl(rawBaseUrl: string): string {
  const trimmedBase = rawBaseUrl.trim() || DEFAULT_GEMINI_BASE_URL;
  const queryIdx = trimmedBase.indexOf('?');
  const pathPart = queryIdx >= 0 ? trimmedBase.slice(0, queryIdx) : trimmedBase;
  const queryPart = queryIdx >= 0 ? trimmedBase.slice(queryIdx) : '';
  const cleanPath = pathPart
    .replace(/\/+$/, '')
    .replace(/\/models\/[^/]+:generateContent$/i, '');
  if (/\/models$/i.test(cleanPath)) {
    return `${cleanPath}${queryPart}`;
  }
  return `${cleanPath}/models${queryPart}`;
}

function validateModelFetchConfig(config: AiVisionProviderConfig | null | undefined): string | null {
  if (!config || typeof config !== 'object') {
    return '请先填写视觉 AI 接口地址与 API Key 再拉取模型列表。';
  }
  const apiKey = typeof config.apiKey === 'string' ? config.apiKey.trim() : '';
  if (!apiKey) {
    return '请先填写 API Key 再拉取模型列表（也可以直接手动输入模型名）。';
  }
  const provider: AiVisionProviderKind =
    config.provider === 'gemini' ? 'gemini' : 'openai-compatible';
  const rawBaseUrl = typeof config.baseUrl === 'string' ? config.baseUrl.trim() : '';
  if (provider === 'openai-compatible') {
    const urlErr = validateEndpointUrlSecurity(rawBaseUrl, true, 'Base URL');
    if (urlErr) return urlErr;
  } else if (rawBaseUrl) {
    const urlErr = validateEndpointUrlSecurity(
      rawBaseUrl,
      true,
      '自定义 Gemini 反代地址',
      '（或留空使用官方默认地址）',
    );
    if (urlErr) return urlErr;
  }
  return null;
}

/**
 * Builds the `GET /models` HTTP request for OpenAI-compatible or Google Gemini native endpoints.
 * For Gemini, the API key is sent strictly via the `x-goog-api-key` header and NEVER in the URL query.
 */
export function buildAiVisionModelsRequest(
  config: AiVisionProviderConfig,
): AiVisionModelsHttpRequest {
  const sanitized = sanitizeConfigObject(config);
  const apiKey = sanitized.apiKey.trim();

  if (sanitized.provider === 'gemini') {
    const headers: Record<string, string> = {};
    if (apiKey) {
      headers['x-goog-api-key'] = apiKey;
    }
    return {
      url: normalizeGeminiModelsUrl(sanitized.baseUrl),
      method: 'GET',
      headers,
    };
  }

  const headers: Record<string, string> = {};
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return {
    url: normalizeOpenAiModelsUrl(sanitized.baseUrl),
    method: 'GET',
    headers,
  };
}

function parseOpenAiModelsList(rawItems: readonly unknown[]): AiVisionModelInfo[] {
  const map = new Map<string, AiVisionModelInfo>();
  for (const item of rawItems) {
    if (typeof item === 'string') {
      const id = item.trim();
      if (id && !map.has(id)) {
        map.set(id, { id });
      }
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawId =
      typeof rec.id === 'string'
        ? rec.id
        : typeof rec.name === 'string'
          ? rec.name
          : '';
    const id = rawId.trim();
    if (!id || map.has(id)) continue;
    const displayName =
      typeof rec.displayName === 'string' && rec.displayName.trim()
        ? rec.displayName.trim()
        : typeof rec.display_name === 'string' && rec.display_name.trim()
          ? rec.display_name.trim()
          : undefined;
    map.set(id, displayName && displayName !== id ? { id, displayName } : { id });
  }
  return Array.from(map.values()).sort((a, b) => a.id.localeCompare(b.id));
}

function parseGeminiModelsList(rawItems: readonly unknown[]): AiVisionModelInfo[] {
  const supported = new Map<string, AiVisionModelInfo>();
  const allValid = new Map<string, AiVisionModelInfo>();
  let sawMethodsMetadata = false;

  for (const item of rawItems) {
    if (typeof item === 'string') {
      const id = item.trim().replace(/^models\//i, '');
      if (id && !allValid.has(id)) {
        allValid.set(id, { id });
        supported.set(id, { id });
      }
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawName =
      typeof rec.name === 'string'
        ? rec.name
        : typeof rec.id === 'string'
          ? rec.id
          : '';
    const id = rawName.trim().replace(/^models\//i, '');
    if (!id) continue;

    const displayName =
      typeof rec.displayName === 'string' && rec.displayName.trim()
        ? rec.displayName.trim()
        : undefined;
    const info: AiVisionModelInfo =
      displayName && displayName !== id ? { id, displayName } : { id };

    if (!allValid.has(id)) {
      allValid.set(id, info);
    }

    const methods = rec.supportedGenerationMethods;
    if (Array.isArray(methods)) {
      sawMethodsMetadata = true;
      const supportsGenerate = methods.some(
        (m) => typeof m === 'string' && m.trim().toLowerCase() === 'generatecontent',
      );
      if (supportsGenerate && !supported.has(id)) {
        supported.set(id, info);
      }
    } else if (!supported.has(id)) {
      supported.set(id, info);
    }
  }

  const chosen = sawMethodsMetadata && supported.size > 0 ? supported : allValid;
  return Array.from(chosen.values()).sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Parses model listing JSON returned by OpenAI-compatible (`/models`) or Gemini (`/models`) endpoints.
 */
export function parseAiVisionModelsResponse(
  provider: AiVisionProviderKind,
  json: unknown,
): AiVisionModelInfo[] {
  if (Array.isArray(json)) {
    return provider === 'gemini' ? parseGeminiModelsList(json) : parseOpenAiModelsList(json);
  }
  if (!json || typeof json !== 'object') {
    return [];
  }
  const rec = json as Record<string, unknown>;
  if (provider === 'gemini') {
    if (Array.isArray(rec.models)) {
      return parseGeminiModelsList(rec.models);
    }
    if (Array.isArray(rec.data)) {
      return parseGeminiModelsList(rec.data);
    }
    return [];
  }

  if (Array.isArray(rec.data)) {
    return parseOpenAiModelsList(rec.data);
  }
  if (Array.isArray(rec.models)) {
    return parseOpenAiModelsList(rec.models);
  }
  return [];
}

/**
 * Fetches available models from an OpenAI-compatible or Google Gemini native `/models` endpoint.
 * Failures return plain Chinese messages without blocking manual model name input.
 */
export async function fetchAiVisionModels(
  config: AiVisionProviderConfig,
  opts?: FetchAiVisionModelsOptions,
): Promise<FetchAiVisionModelsResult> {
  const sanitized = sanitizeConfigObject(config);
  const validationError = validateModelFetchConfig(sanitized);
  if (validationError) {
    return {
      ok: false,
      models: [],
      latencyMs: 0,
      message: validationError,
      errorKind: 'invalid_config',
    };
  }

  if (opts?.signal?.aborted) {
    return {
      ok: false,
      models: [],
      latencyMs: 0,
      message: '已取消拉取模型列表。',
      errorKind: 'network',
    };
  }

  const fetchFn =
    opts?.fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchFn) {
    return {
      ok: false,
      models: [],
      latencyMs: 0,
      message: '当前运行环境不支持 fetch 网络请求，请直接手动输入模型名。',
      errorKind: 'network',
    };
  }

  const req = buildAiVisionModelsRequest(sanitized);
  const startedAt = nowMs();
  const linked = createLinkedTimeoutSignal(
    opts?.signal,
    opts?.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
  );

  try {
    const response = await fetchFn(req.url, {
      method: req.method,
      headers: req.headers,
      signal: linked.signal,
    });
    const latencyMs = Math.max(0, Math.round(nowMs() - startedAt));

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      if (response.status === 404 || response.status === 405) {
        return {
          ok: false,
          models: [],
          latencyMs,
          message:
            '该接口未开放模型列表（/models），不影响正常使用，您可以直接在输入框手动填写模型名称。',
          errorKind: 'unknown',
        };
      }
      const translated = translateAiVisionError(null, response.status, bodyText);
      return {
        ok: false,
        models: [],
        latencyMs,
        message: `${redactSecrets(translated.message, sanitized.apiKey)}（不影响使用，仍可手动输入模型名）`,
        errorKind: translated.errorKind,
      };
    }

    let parsedJson: unknown;
    try {
      parsedJson = await response.json();
    } catch {
      return {
        ok: false,
        models: [],
        latencyMs,
        message:
          '模型列表接口返回了非 JSON 内容（可能 Base URL 填成了网页地址），请检查地址或直接手动输入模型名。',
        errorKind: 'unknown',
      };
    }

    const models = parseAiVisionModelsResponse(sanitized.provider, parsedJson);
    if (models.length === 0) {
      return {
        ok: false,
        models: [],
        latencyMs,
        message: '接口返回了空的模型列表，请检查 Key 权限或直接手动输入模型名称。',
        errorKind: 'unknown',
      };
    }

    return {
      ok: true,
      models,
      latencyMs,
      message: `已拉取 ${models.length} 个可用模型（耗时 ${latencyMs} ms）`,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(nowMs() - startedAt));
    if (opts?.signal?.aborted) {
      return {
        ok: false,
        models: [],
        latencyMs,
        message: '已取消拉取模型列表。',
        errorKind: 'network',
      };
    }
    if (linked.didTimeout()) {
      return {
        ok: false,
        models: [],
        latencyMs,
        message: '拉取模型列表超时，请检查网络与代理设置，或直接手动输入模型名称。',
        errorKind: 'network',
      };
    }
    const translated = translateAiVisionError(err);
    return {
      ok: false,
      models: [],
      latencyMs,
      message: `${redactSecrets(translated.message, sanitized.apiKey)}（不影响使用，仍可手动输入模型名）`,
      errorKind: translated.errorKind,
    };
  } finally {
    linked.cleanup();
  }
}

/* -------------------------------------------------------------------------- */
/* 6. Worldbook (`.json` / `.txt`) Known Place-Name Extractor                 */
/* -------------------------------------------------------------------------- */

const SYSTEM_ENTRY_ZH_SUBSTRING_RE =
  /(?:状态栏|属性栏|任务栏|状态面板|提示词|写作规则|写作要求|输出格式|输出规则|格式说明|格式要求|规则说明|设定说明|注意事项|作者说明|更新日志|思维链|防抢话|系统提示|系统设定|系统指令|系统规则|变量模板|变量更新|前端美化|正则脚本|文风)/;

const SYSTEM_ENTRY_ZH_BOUNDED_RE =
  /(?:^|[\s[\]【】()（）_:/：\-—、，,])(?:系统|规则|指令|格式|变量|前端|美化|正则|模板|预设)(?:$|[\s[\]【】()（）_:/：\-—、，,])|(?:写作|角色|聊天|回复|输出|全局|通用|基础|底层|核心|战斗|检定|叙事|面板|界面)(?:系统|规则|指令|格式|变量|前端|美化|正则|模板|预设)|(?:系统|规则|指令|格式|变量|前端|美化|正则|模板|预设)(?:说明|要求|约束|规范|设置|配置|协议|脚本|样式|面板|界面|更新|管理|提示)/;

const SYSTEM_ENTRY_EN_RE =
  /(?:^|[^a-zA-Z])(?:mvu|ooc|nsfw|cot|system|prompt|rules?|status\s*bar|format|meta|template|regex|script|changelog|css|html)(?:$|[^a-zA-Z])/i;

const SYSTEM_NOISE_WORDS = new Set([
  '系统',
  '规则',
  '状态栏',
  '状态',
  '提示词',
  '指令',
  '格式',
  '输出',
  '输出格式',
  '写作规则',
  '写作要求',
  '文风',
  '注意事项',
  '简介',
  '说明',
  '目录',
  '总览',
  '世界观',
  '背景设定',
  '通用设定',
  '人物',
  '人物列表',
  '角色',
  '主角',
  '配角',
  'npc',
  '好感度',
  '属性',
  '属性栏',
  '面板',
  '背包',
  '装备',
  '物品',
  '道具',
  '技能',
  '魔法体系',
  '力量体系',
  '等级',
  '货币',
  '历法',
  '时间',
  '日期',
  '天气',
  '任务',
  '任务栏',
  '变量',
  '前端',
  '美化',
  '正则',
  '模板',
  '更新日志',
  'system',
  'rule',
  'rules',
  'status',
  'statusbar',
  'prompt',
  'ooc',
  'meta',
  'config',
  'variable',
  'variables',
  'template',
  'regex',
  'script',
  'html',
  'css',
  'ui',
  'mvu',
  'cot',
  'nsfw',
  'character',
  'characters',
  'inventory',
  'stats',
  'quest',
  'quests',
]);

const GEO_TITLE_PREFIX_RE =
  /^(?:[[【(（]\s*(?:地点|地名|地理|地区|区域|城镇|城市|势力|国家|王国|帝国|地标|位置|场景|地图|城邦|港口|要塞|区域设定|势力设定|地理设定)\s*[\]】)）]\s*[:：\-—]?\s*|(?:地点|地名|地理|地区|区域|城镇|城市|势力|国家|地标|位置|场景)\s*[:：]\s*)/;

const MARKDOWN_LIST_PREFIX_RE = /^\s*(?:[-*+•·]|#{1,6}|\d+[.、)）])\s+/;
const PURE_SYMBOL_OR_NUMBER_RE = /^[\d\s.,:;!?@#$%^&*()_+\-=[\]{}|\\/<>~`'"—–·•…，。！？；：、（）【】《》「」『』“”‘’]+$/;
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/;

function isSystemEntryTitle(rawTitle: string): boolean {
  const trimmed = rawTitle.trim();
  if (!trimmed) return false;
  if (/^[[【]\s*(?:系统|规则|状态栏|提示|指令|变量|前端|美化|正则|system|meta|ooc|mvu|prompt|ui)(?:$|[\s\]】:/：_-])/i.test(trimmed)) {
    return true;
  }
  return (
    SYSTEM_ENTRY_ZH_SUBSTRING_RE.test(trimmed) ||
    SYSTEM_ENTRY_ZH_BOUNDED_RE.test(trimmed) ||
    SYSTEM_ENTRY_EN_RE.test(trimmed)
  );
}

function cleanPlaceCandidate(raw: string): string | null {
  let candidate = raw.replace(/\uFEFF/g, '').trim();
  if (!candidate) return null;

  // Strip Markdown bullets and surrounding quotes
  candidate = candidate.replace(MARKDOWN_LIST_PREFIX_RE, '').trim();
  candidate = candidate.replace(/^[「『“"'`]+|[」』”"'`]+$/g, '').trim();

  // Reject explicit system/meta tag prefixes before stripping benign geo tags
  if (isSystemEntryTitle(candidate)) return null;

  // Strip benign geography category prefixes (e.g. "[地点] 铁关王城" -> "铁关王城")
  candidate = candidate.replace(GEO_TITLE_PREFIX_RE, '').trim();
  candidate = candidate.replace(/^[「『“"'`]+|[」』”"'`]+$/g, '').trim();

  if (candidate.length < 2) return null;
  if (/[\r\n。！？!?]/.test(candidate)) return null;

  // Reject SillyTavern regex keys (/foo|bar/i), HTML tags, macros, URLs
  if (/^\/.+\/[gimsuy]*$/.test(candidate)) return null;
  if (/<\/?[a-z][^>]*>/i.test(candidate)) return null;
  if (/\{\{[^}]+\}\}|\$\{[^}]+\}/.test(candidate)) return null;
  if (/^https?:\/\//i.test(candidate)) return null;

  // Reject pure punctuation / digits
  if (PURE_SYMBOL_OR_NUMBER_RE.test(candidate)) return null;

  // Reject overlong prose descriptions
  const hasCjk = CJK_CHAR_RE.test(candidate);
  if ((hasCjk && candidate.length > 20) || candidate.length > 36) return null;

  // Reject common non-place system words
  const lower = candidate.toLowerCase();
  const compactLower = lower.replace(/[\s_-]+/g, '');
  if (SYSTEM_NOISE_WORDS.has(lower) || SYSTEM_NOISE_WORDS.has(compactLower)) return null;

  return candidate;
}

function isRegexKeyword(text: string): boolean {
  const trimmed = text.trim();
  return /^\/.+\/[gimsuy]*$/.test(trimmed);
}

function splitDelimitedTokens(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed || isRegexKeyword(trimmed)) return [];
  return trimmed
    .split(/[\r\n,，、;；\t|]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !isRegexKeyword(s));
}

function collectPlaceCollector() {
  const places: string[] = [];
  const seen = new Set<string>();

  const add = (raw: string): void => {
    if (places.length >= MAX_WORLDBOOK_PLACES) return;
    const cleaned = cleanPlaceCandidate(raw);
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    places.push(cleaned);
  };

  const addKeywordField = (val: unknown): void => {
    if (typeof val === 'string') {
      for (const token of splitDelimitedTokens(val)) {
        add(token);
      }
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string') {
          for (const token of splitDelimitedTokens(item)) {
            add(token);
          }
        }
      }
    }
  };

  return { places, add, addKeywordField };
}

function extractEntryObjectPlaces(
  entry: Record<string, unknown>,
  collector: ReturnType<typeof collectPlaceCollector>,
): void {
  const titleFields = [entry.comment, entry.name, entry.title, entry.label].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );

  // Skip the entire entry when its title explicitly identifies a system/rule/status-bar entry
  if (titleFields.some((t) => isSystemEntryTitle(t))) {
    return;
  }

  for (const title of titleFields) {
    // Allow titles that list multiple names separated by "/" or "、"
    if (/[、/|]/.test(title)) {
      for (const part of title.split(/[、/|]+/)) {
        collector.add(part);
      }
    } else {
      collector.add(title);
    }
  }

  collector.addKeywordField(entry.key);
  collector.addKeywordField(entry.keys);
  collector.addKeywordField(entry.secondary_keys);
  collector.addKeywordField(entry.keysecondary);
  collector.addKeywordField(entry.aliases);
}

function extractSillyTavernEntriesList(root: Record<string, unknown>): unknown[] | null {
  const unwrapEntries = (candidate: unknown): unknown[] | null => {
    if (Array.isArray(candidate)) {
      return candidate;
    }
    if (candidate && typeof candidate === 'object') {
      const rec = candidate as Record<string, unknown>;
      const keys = Object.keys(rec).filter((k) => !FORBIDDEN_KEYS.has(k));
      if (keys.length === 0) return [];
      const values = keys.map((k) => rec[k]);
      const hasWorldbookEntryShape = values.some(
        (v) =>
          v &&
          typeof v === 'object' &&
          !Array.isArray(v) &&
          ('key' in (v as Record<string, unknown>) ||
            'keys' in (v as Record<string, unknown>) ||
            'comment' in (v as Record<string, unknown>) ||
            'content' in (v as Record<string, unknown>) ||
            'uid' in (v as Record<string, unknown>)),
      );
      if (hasWorldbookEntryShape) {
        return values;
      }
    }
    return null;
  };

  if ('entries' in root) {
    const direct = unwrapEntries(root.entries);
    if (direct !== null) return direct;
  }

  const charBook = root.character_book as Record<string, unknown> | undefined;
  if (charBook && typeof charBook === 'object' && 'entries' in charBook) {
    const fromBook = unwrapEntries(charBook.entries);
    if (fromBook !== null) return fromBook;
  }

  const dataNode = root.data as Record<string, unknown> | undefined;
  if (dataNode && typeof dataNode === 'object') {
    const nestedBook = dataNode.character_book as Record<string, unknown> | undefined;
    if (nestedBook && typeof nestedBook === 'object' && 'entries' in nestedBook) {
      const fromNested = unwrapEntries(nestedBook.entries);
      if (fromNested !== null) return fromNested;
    }
  }

  return null;
}

/**
 * Extracts a deduplicated, noise-filtered list of known place names (up to 120)
 * from SillyTavern Worldbook JSON (`entries` map or array), generic JSON arrays/objects,
 * or delimiter-separated plain text (`.txt`).
 */
export function extractKnownPlacesFromWorldbookText(
  rawText: string,
  fileName?: string,
): WorldbookPlaceExtractionResult {
  const cleanedRaw = typeof rawText === 'string' ? rawText.replace(/^\uFEFF/, '').trim() : '';
  const looksJsonName = Boolean(fileName && /\.json$/i.test(fileName.trim()));

  if (!cleanedRaw) {
    return {
      places: [],
      sourceFormat: looksJsonName ? 'json-generic' : 'plain-text',
      entryCount: 0,
    };
  }

  const collector = collectPlaceCollector();

  if (cleanedRaw.startsWith('{') || cleanedRaw.startsWith('[')) {
    let parsed: unknown = undefined;
    let parsedOk = false;
    try {
      parsed = JSON.parse(cleanedRaw);
      parsedOk = true;
    } catch {
      parsedOk = false;
    }

    if (parsedOk && parsed !== null && typeof parsed === 'object') {
      // 1. JSON Array: ["铁关王城", "翡翠港"] or [{ name, title, comment, key }]
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string') {
            collector.add(item);
          } else if (item && typeof item === 'object' && !Array.isArray(item)) {
            extractEntryObjectPlaces(item as Record<string, unknown>, collector);
          }
        }
        return {
          places: collector.places,
          sourceFormat: 'json-array',
          entryCount: parsed.length,
        };
      }

      const root = parsed as Record<string, unknown>;

      // 2. SillyTavern Worldbook (`entries` object map or array, or Character Card `character_book`)
      const stEntries = extractSillyTavernEntriesList(root);
      if (stEntries !== null) {
        for (const entry of stEntries) {
          if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
            extractEntryObjectPlaces(entry as Record<string, unknown>, collector);
          } else if (typeof entry === 'string') {
            collector.add(entry);
          }
        }
        return {
          places: collector.places,
          sourceFormat: 'sillytavern-worldbook',
          entryCount: stEntries.length,
        };
      }

      // 3. Generic JSON object (e.g. { places: [...], realms: [...], settlements: [...] })
      let genericEntryCount = 0;
      const walkGeneric = (node: unknown, depth: number): void => {
        if (depth > 4 || collector.places.length >= MAX_WORLDBOOK_PLACES) return;
        if (Array.isArray(node)) {
          for (const item of node) {
            if (typeof item === 'string') {
              genericEntryCount += 1;
              collector.add(item);
            } else if (item && typeof item === 'object' && !Array.isArray(item)) {
              genericEntryCount += 1;
              extractEntryObjectPlaces(item as Record<string, unknown>, collector);
            } else if (Array.isArray(item)) {
              walkGeneric(item, depth + 1);
            }
          }
          return;
        }
        if (node && typeof node === 'object') {
          const rec = node as Record<string, unknown>;
          const ownKeys = Object.keys(rec).filter((k) => !FORBIDDEN_KEYS.has(k));
          const hasDirectNameFields =
            typeof rec.name === 'string' ||
            typeof rec.title === 'string' ||
            typeof rec.comment === 'string';
          if (hasDirectNameFields) {
            genericEntryCount += 1;
            extractEntryObjectPlaces(rec, collector);
          }
          for (const key of ownKeys) {
            const val = rec[key];
            if (Array.isArray(val) || (val && typeof val === 'object')) {
              walkGeneric(val, depth + 1);
            }
          }
        }
      };

      walkGeneric(root, 0);
      return {
        places: collector.places,
        sourceFormat: 'json-generic',
        entryCount: genericEntryCount,
      };
    }
  }

  // 4. Plain text (`.txt` or freeform newline/comma/Chinese-comma separated list)
  const rawTokens = splitDelimitedTokens(cleanedRaw);
  for (const token of rawTokens) {
    collector.add(token);
  }
  return {
    places: collector.places,
    sourceFormat: 'plain-text',
    entryCount: rawTokens.length,
  };
}

/* -------------------------------------------------------------------------- */
/* 7. Full-Auto Concurrent 1:1 Vision Extraction Pipeline                     */
/* -------------------------------------------------------------------------- */

interface PlannedExtractionStep {
  stepIndex: number;
  chunkLabel: string;
  isMacro: boolean;
  isRoadPass?: boolean;
  cropPixelRect: [number, number, number, number];
  worldBounds: BBox;
  /** `2800` for macro overview & road-completion pass; strictly `undefined` for 1:1 native lossless chunks. */
  maxOutputEdge?: number;
  /** Current 2×2 sub-chunk split depth (`0` = primary chunk, `1` = already split once). */
  splitDepth: number;
}

function estimateBase64ByteLength(base64: string): number {
  const clean = base64.replace(/\s+/g, '');
  if (!clean) return 0;
  let padding = 0;
  if (clean.endsWith('==')) padding = 2;
  else if (clean.endsWith('=')) padding = 1;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

function isExplicitEmptyMapJson(rawText: string): boolean {
  const fenceMatch = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(rawText);
  const candidate = (fenceMatch ? fenceMatch[1] : rawText).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return false;
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const rec = parsed as Record<string, unknown>;
    const hasAtLeastOneKey =
      Array.isArray(rec.realms) ||
      Array.isArray(rec.provinces) ||
      Array.isArray(rec.settlements) ||
      Array.isArray(rec.routes);
    if (!hasAtLeastOneKey) return false;
    const realmsEmpty = !Array.isArray(rec.realms) || rec.realms.length === 0;
    const provincesEmpty = !Array.isArray(rec.provinces) || rec.provinces.length === 0;
    const settlementsEmpty = !Array.isArray(rec.settlements) || rec.settlements.length === 0;
    const routesEmpty = !Array.isArray(rec.routes) || rec.routes.length === 0;
    return realmsEmpty && provincesEmpty && settlementsEmpty && routesEmpty;
  } catch {
    return false;
  }
}

async function normalizeStepImage(
  rendered: Blob | AiStepImagePayload | string,
): Promise<AiStepImagePayload & { byteLength: number }> {
  if (typeof rendered === 'string') {
    const stripped = stripDataUrlPrefix(rendered);
    const mimeType = stripped.detectedMime || DEFAULT_AI_DIRECT_MIME_TYPE;
    return {
      dataUrl: `data:${mimeType};base64,${stripped.base64}`,
      base64: stripped.base64,
      mimeType,
      byteLength: estimateBase64ByteLength(stripped.base64),
    };
  }
  if (typeof Blob !== 'undefined' && rendered instanceof Blob) {
    const encoded = await blobToBase64DataUrl(rendered);
    return {
      ...encoded,
      byteLength: rendered.size,
    };
  }
  const obj = rendered as AiStepImagePayload;
  const stripped = stripDataUrlPrefix(obj.base64 || obj.dataUrl || '');
  const mimeType = obj.mimeType?.trim() || stripped.detectedMime || DEFAULT_AI_DIRECT_MIME_TYPE;
  const byteLength =
    typeof obj.byteLength === 'number' && Number.isFinite(obj.byteLength) && obj.byteLength >= 0
      ? obj.byteLength
      : estimateBase64ByteLength(stripped.base64);
  return {
    dataUrl: obj.dataUrl?.startsWith('data:')
      ? obj.dataUrl
      : `data:${mimeType};base64,${stripped.base64}`,
    base64: stripped.base64,
    mimeType,
    byteLength,
  };
}

/**
 * Runs the pure-browser BYOK full-auto vision AI map extraction pipeline:
 *
 * - `mode === 'macro'`: renders 1 ruled macro overview (`maxOutputEdge: 2800`) and invokes `onChunkResult` immediately.
 * - `mode === 'hd-chunks'`:
 *   1. Runs Step 0 macro overview (`maxOutputEdge: 2800`) first so major realm borders & trunk routes appear right away.
 *   2. Plans 1:1 native-pixel lossless grid chunks (`planAiLosslessGridChunks`) and dispatches them through a
 *      bounded concurrency pool (`1..3`, default `2`) with `maxOutputEdge: undefined` (ZERO downscaling!).
 *   3. Retries `429` / `5xx` / transient network errors up to 2 times with exponential backoff (`800ms`, `2000ms`),
 *      aborting immediately if `signal.aborted` triggers.
 *   4. Streams each completed chunk immediately via `onChunkResult` + `onProgress`, preserves completed chunks on
 *      partial failure (`partial_error`) or user cancellation (`aborted`).
 */
export async function runAutoAiMapExtraction(
  options: RunAutoAiMapExtractionOptions,
): Promise<RunAutoAiMapExtractionSummary> {
  const sanitizedConfig = sanitizeConfigObject(options.config);
  const signal = options.signal;
  const retryDelays =
    options.retryDelaysMs && options.retryDelaysMs.length > 0
      ? options.retryDelaysMs
      : DEFAULT_RETRY_DELAYS_MS;
  const stepTimeoutMs = options.requestTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const maxImageBytes =
    typeof options.maxImageBytes === 'number' &&
    Number.isFinite(options.maxImageBytes) &&
    options.maxImageBytes > 0
      ? options.maxImageBytes
      : AI_VISION_MAX_IMAGE_BYTES;
  const maxSplitDepth =
    typeof options.maxSubChunkSplitDepth === 'number' &&
    Number.isFinite(options.maxSubChunkSplitDepth)
      ? Math.max(0, Math.min(AI_VISION_MAX_SUBCHUNK_SPLIT_DEPTH, Math.round(options.maxSubChunkSplitDepth)))
      : AI_VISION_MAX_SUBCHUNK_SPLIT_DEPTH;

  const discoveredRealmKeys = new Set<string>();
  const discoveredProvinceKeys = new Set<string>();
  const discoveredSettlementKeys = new Set<string>();
  const discoveredRouteKeys = new Set<string>();
  const discoveredRealmDisplayNames: string[] = [];
  const discoveredSettlementCatalog: AiRoadPassSettlementSummary[] = [];
  const discoveredRoutePairLabels: string[] = [];
  const discoveredRoutePairKeySet = new Set<string>();
  const activeChunkLabels = new Set<string>();
  const errors: string[] = [];

  let completedSteps = 0;
  let failedChunks = 0;
  let retriedChunks = 0;
  let lastError: string | undefined;
  let totalSteps = 0;

  const emitProgress = (
    phase: AiAutoExtractionProgress['phase'],
    statusMessage: string,
  ): void => {
    options.onProgress?.({
      phase,
      completedSteps,
      totalSteps,
      activeChunkLabels: Array.from(activeChunkLabels),
      failedChunks,
      retriedChunks,
      discoveredRealms: discoveredRealmKeys.size,
      discoveredProvinces: discoveredProvinceKeys.size,
      discoveredSettlements: discoveredSettlementKeys.size,
      discoveredRoutes: discoveredRouteKeys.size,
      statusMessage,
      lastError,
    });
  };

  if (signal?.aborted) {
    emitProgress('aborted', '已取消 AI 全自动识图。');
    return {
      status: 'aborted',
      completedSteps: 0,
      totalSteps: 0,
      failedSteps: 0,
      discoveredRealms: 0,
      discoveredProvinces: 0,
      discoveredSettlements: 0,
      discoveredRoutes: 0,
      errors: [],
    };
  }

  const validationError = validateAiVisionConfig(sanitizedConfig);
  if (validationError) {
    lastError = validationError;
    errors.push(validationError);
    emitProgress('error', validationError);
    return {
      status: 'partial_error',
      completedSteps: 0,
      totalSteps: 0,
      failedSteps: 1,
      discoveredRealms: 0,
      discoveredProvinces: 0,
      discoveredSettlements: 0,
      discoveredRoutes: 0,
      errors,
    };
  }

  const fetchFn =
    options.fetchImpl ??
    (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchFn) {
    const noFetchMsg = '当前运行环境不支持 fetch 网络请求，无法执行全自动识图。';
    lastError = noFetchMsg;
    errors.push(noFetchMsg);
    emitProgress('error', noFetchMsg);
    return {
      status: 'partial_error',
      completedSteps: 0,
      totalSteps: 0,
      failedSteps: 1,
      discoveredRealms: 0,
      discoveredProvinces: 0,
      discoveredSettlements: 0,
      discoveredRoutes: 0,
      errors,
    };
  }

  const safeW = Math.max(1, Math.round(Number.isFinite(options.sourceWidth) ? options.sourceWidth : 1));
  const safeH = Math.max(1, Math.round(Number.isFinite(options.sourceHeight) ? options.sourceHeight : 1));

  // Deduplicate & cap optional known place hints
  const hintCollector = collectPlaceCollector();
  if (Array.isArray(options.knownPlaces)) {
    for (const p of options.knownPlaces) {
      if (typeof p === 'string') {
        const trimmed = p.trim();
        if (trimmed && hintCollector.places.length < MAX_WORLDBOOK_PLACES) {
          hintCollector.add(trimmed);
        }
      }
    }
  }
  const worldbookHints =
    hintCollector.places.length > 0 ? hintCollector.places.join('、') : undefined;

  // Build planned extraction steps
  const macroStep: PlannedExtractionStep = {
    stepIndex: 0,
    chunkLabel: '宏观总图',
    isMacro: true,
    cropPixelRect: [0, 0, safeW, safeH],
    worldBounds: options.worldBounds,
    maxOutputEdge: AI_MACRO_MAX_OUTPUT_EDGE,
    splitDepth: 0,
  };

  const chunkSteps: PlannedExtractionStep[] =
    options.mode === 'hd-chunks'
      ? planAiLosslessGridChunks(safeW, safeH, options.worldBounds).map((chunk, idx) => ({
          stepIndex: idx + 1,
          chunkLabel: chunk.label,
          isMacro: false,
          cropPixelRect: chunk.pixelRect,
          worldBounds: chunk.worldBounds,
          // Strictly undefined => 1:1 native lossless pixels with zero downscaling!
          maxOutputEdge: undefined,
          splitDepth: 0,
        }))
      : [];

  totalSteps = 1 + chunkSteps.length;
  let nextDynamicStepIndex = totalSteps;

  emitProgress(
    'preparing',
    options.mode === 'macro'
      ? '正在生成宏观总图坐标尺参考图...'
      : `已规划 1 张宏观总图 + ${chunkSteps.length} 块 1:1 无损分块，即将开始识图...`,
  );

  const recordDiscoveredPayload = (payload: AiMapExtractPayload, stepIndex: number): void => {
    for (const realm of payload.realms) {
      const key = normalizeNameKey(realm.name);
      if (key && !discoveredRealmKeys.has(key)) {
        discoveredRealmKeys.add(key);
        if (discoveredRealmDisplayNames.length < 40) {
          discoveredRealmDisplayNames.push(realm.name.trim());
        }
      }
    }
    for (const prov of payload.provinces ?? []) {
      const key = normalizeNameKey(prov.name);
      if (key) discoveredProvinceKeys.add(key);
    }
    for (const stl of payload.settlements) {
      const key = normalizeNameKey(stl.name);
      if (!key) continue;
      const isNewName = !discoveredSettlementKeys.has(key);
      discoveredSettlementKeys.add(key);
      if (isNewName) {
        const tooClose = discoveredSettlementCatalog.some(
          (existing) =>
            Math.hypot(
              existing.position[0] - stl.position[0],
              existing.position[1] - stl.position[1],
            ) <= 24,
        );
        if (!tooClose) {
          discoveredSettlementCatalog.push({
            name: stl.name.trim(),
            kind: stl.kind,
            position: [stl.position[0], stl.position[1]],
            realmName: stl.realmName?.trim() || undefined,
          });
        }
      }
    }
    for (let i = 0; i < payload.routes.length; i += 1) {
      const route = payload.routes[i];
      const kind = route.kind ?? 'road';
      if (route.fromName && route.toName) {
        const pair = [normalizeNameKey(route.fromName), normalizeNameKey(route.toName)]
          .sort()
          .join('::');
        discoveredRouteKeys.add(`ep:${pair}:${kind}`);
        const pairKey = `${pair}::${kind}`;
        if (!discoveredRoutePairKeySet.has(pairKey)) {
          discoveredRoutePairKeySet.add(pairKey);
          discoveredRoutePairLabels.push(
            `${route.fromName.trim()}—${route.toName.trim()}`,
          );
        }
      } else if (route.name?.trim()) {
        discoveredRouteKeys.add(`nm:${normalizeNameKey(route.name)}:${kind}`);
      } else {
        discoveredRouteKeys.add(`anon:${stepIndex}:${i}`);
      }
    }
  };

  const renderImageForStep = async (
    step: PlannedExtractionStep,
  ): Promise<AiStepImagePayload & { byteLength: number }> => {
    if (options.imageRenderer) {
      const customRendered = await options.imageRenderer({
        stepIndex: step.stepIndex,
        totalSteps,
        chunkLabel: step.chunkLabel,
        isMacro: step.isMacro,
        isRoadPass: step.isRoadPass,
        cropPixelRect: step.cropPixelRect,
        worldBounds: step.worldBounds,
        maxOutputEdge: step.maxOutputEdge,
        mimeType: DEFAULT_AI_DIRECT_MIME_TYPE,
        quality: DEFAULT_AI_DIRECT_QUALITY,
        maxBytes: maxImageBytes,
        splitDepth: step.splitDepth,
      });
      return normalizeStepImage(customRendered);
    }

    const blob = await renderRuledReferenceImage(
      options.sourceImage,
      safeW,
      safeH,
      step.cropPixelRect,
      step.worldBounds,
      {
        title: step.chunkLabel,
        maxOutputEdge: step.maxOutputEdge,
        mimeType: DEFAULT_AI_DIRECT_MIME_TYPE,
        quality: DEFAULT_AI_DIRECT_QUALITY,
        maxBytes: maxImageBytes,
      },
    );
    const encoded = await blobToBase64DataUrl(blob);
    return {
      ...encoded,
      byteLength: blob.size,
    };
  };

  const splitStepInto2x2SubSteps = (step: PlannedExtractionStep): PlannedExtractionStep[] => {
    const subs = splitCropRectInto2x2SubChunks(step.cropPixelRect, step.worldBounds);
    return subs.map((sub) => {
      const assignedIndex = nextDynamicStepIndex;
      nextDynamicStepIndex += 1;
      return {
        stepIndex: assignedIndex,
        chunkLabel: `${step.chunkLabel} · ${sub.quadrantLabel}(${sub.subIndex}/4)`,
        isMacro: false,
        cropPixelRect: sub.pixelRect,
        worldBounds: sub.worldBounds,
        // Strictly undefined => 1:1 native pixels preserved even when subdivided!
        maxOutputEdge: undefined,
        splitDepth: step.splitDepth + 1,
      };
    });
  };

  let macroRealmHintNames: string[] = [];

  const buildPromptForStep = (step: PlannedExtractionStep): string => {
    if (step.isRoadPass) {
      return buildAiRoadCompletionPrompt(
        options.worldBounds,
        discoveredSettlementCatalog,
        {
          existingRoutePairs: discoveredRoutePairLabels,
          worldbookHints,
        },
      );
    }

    if (step.isMacro) {
      const extraInstructions =
        options.mode === 'hd-chunks'
          ? '当前为第 1 步【宏观总览】，请优先勾勒主要国家/势力的整体疆域边界、二级行省分区、重要首都大城与跨区域主干弯路（每条路采样 3~8 个弯曲 waypoints）；后续 1:1 高清分块会继续补全细小城镇。'
          : undefined;
      return buildAiExtractionPrompt(options.worldBounds, {
        worldbookHints,
        extraInstructions,
      });
    }

    const hintNames =
      macroRealmHintNames.length > 0 ? macroRealmHintNames : discoveredRealmDisplayNames;
    const macroHint =
      hintNames.length > 0
        ? `已在宏观总图识别出的主要势力名称（遇到同名领土、行省归属或城镇归属时请优先沿用相同名称便于自动融合）：${hintNames.join('、')}`
        : undefined;

    return buildAiExtractionPrompt(options.worldBounds, {
      chunkLabel: step.chunkLabel,
      chunkBounds: step.worldBounds,
      worldbookHints,
      extraInstructions: macroHint,
    });
  };

  interface OrderedSlotContext {
    slotIndex: number;
    buffer: AiAutoExtractionChunkResult[];
    canEmitImmediately: () => boolean;
  }

  const executeSingleStep = async (
    step: PlannedExtractionStep,
    slotCtx?: OrderedSlotContext,
  ): Promise<void> => {
    if (signal?.aborted) return;

    const phase: AiAutoExtractionProgress['phase'] = step.isMacro
      ? 'macro'
      : step.isRoadPass
        ? 'roads'
        : 'chunks';
    activeChunkLabels.add(step.chunkLabel);
    emitProgress(
      phase,
      step.isMacro
        ? '正在识别宏观总图，勾勒主要势力、行省与干线...'
        : step.isRoadPass
          ? `正在执行「${step.chunkLabel}」（汇总 ${discoveredSettlementCatalog.length} 座城镇，补全跨分块弯路）...`
          : `正在精读 ${step.chunkLabel}（已完成 ${completedSteps}/${totalSteps}）...`,
    );

    try {
      const imagePayload = await renderImageForStep(step);
      if (signal?.aborted) return;

      const canSubdivide = !step.isMacro && !step.isRoadPass && step.splitDepth < maxSplitDepth;

      // Pre-send byte budget guard: if a 1:1 chunk STILL exceeds maxImageBytes even after JPEG
      // quality ladder down to 0.72, subdivide into 2×2 native 1:1 sub-chunks without downscaling!
      if (canSubdivide && imagePayload.byteLength > maxImageBytes) {
        activeChunkLabels.delete(step.chunkLabel);
        const subSteps = splitStepInto2x2SubSteps(step);
        totalSteps += subSteps.length - 1;
        retriedChunks += 1;
        const mib = (imagePayload.byteLength / (1024 * 1024)).toFixed(2);
        emitProgress(
          phase,
          `${step.chunkLabel} 编码后仍达 ${mib} MiB，自动拆分为 2×2 原像素子块精读...`,
        );
        for (const subStep of subSteps) {
          if (signal?.aborted) return;
          await executeSingleStep(subStep, slotCtx);
        }
        return;
      }

      const prompt = buildPromptForStep(step);
      const req =
        sanitizedConfig.provider === 'gemini'
          ? buildGeminiVisionRequest(
              sanitizedConfig,
              imagePayload.base64,
              imagePayload.mimeType,
              prompt,
            )
          : buildOpenAiVisionRequest(sanitizedConfig, imagePayload.dataUrl, prompt);

      const serializedBody = JSON.stringify(req.body);
      // Track the effective upload size (larger of binary image or full JSON request body) for 413/CORS diagnostics
      const uploadPayloadBytes = Math.max(imagePayload.byteLength, serializedBody.length);

      const maxRetries = retryDelays.length;
      let rawText = '';

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        if (signal?.aborted) return;

        const linked = createLinkedTimeoutSignal(signal, stepTimeoutMs);
        let response: Response;
        try {
          response = await fetchFn(req.url, {
            method: req.method,
            headers: req.headers,
            body: serializedBody,
            signal: linked.signal,
          });
        } catch (fetchErr) {
          const timedOut = linked.didTimeout();
          linked.cleanup();
          if (signal?.aborted) return;

          const translated = timedOut
            ? {
                errorKind: 'network' as const,
                message: '单块识图请求超时，网络连接不稳定或模型响应过慢。',
                retryable: true,
              }
            : translateAiVisionError(fetchErr, undefined, undefined, {
                payloadBytes: uploadPayloadBytes,
              });

          // If a >5 MiB chunk triggers Failed to fetch (likely gateway 413 without CORS headers),
          // subdivide into 2×2 native 1:1 sub-chunks once rather than giving up immediately.
          if (
            canSubdivide &&
            translated.errorKind === 'cors' &&
            uploadPayloadBytes > AI_VISION_LARGE_UPLOAD_WARN_BYTES
          ) {
            activeChunkLabels.delete(step.chunkLabel);
            const subSteps = splitStepInto2x2SubSteps(step);
            totalSteps += subSteps.length - 1;
            retriedChunks += 1;
            emitProgress(
              phase,
              `${step.chunkLabel} 疑似因体积过大被网关中断，自动拆分为 2×2 原像素子块重试...`,
            );
            for (const subStep of subSteps) {
              if (signal?.aborted) return;
              await executeSingleStep(subStep, slotCtx);
            }
            return;
          }

          if (translated.retryable && attempt < maxRetries) {
            retriedChunks += 1;
            emitProgress(
              phase,
              `${step.chunkLabel} 网络波动，正在等待第 ${attempt + 1} 次自动重试...`,
            );
            await sleepWithAbort(retryDelays[attempt], signal);
            continue;
          }
          throw new Error(redactSecrets(translated.message, sanitizedConfig.apiKey));
        }

        if (signal?.aborted) {
          linked.cleanup();
          return;
        }

        if (!response.ok) {
          const bodyText = await response.text().catch(() => '');
          linked.cleanup();
          if (signal?.aborted) return;

          const translated = translateAiVisionError(null, response.status, bodyText, {
            payloadBytes: uploadPayloadBytes,
          });

          // HTTP 413 / inline attachment limit on a 1:1 chunk -> subdivide into 2×2 native 1:1 sub-chunks (max depth 1)
          if (canSubdivide && translated.errorKind === 'payload_too_large') {
            activeChunkLabels.delete(step.chunkLabel);
            const subSteps = splitStepInto2x2SubSteps(step);
            totalSteps += subSteps.length - 1;
            retriedChunks += 1;
            emitProgress(
              phase,
              `${step.chunkLabel} 超出接口附件大小上限（HTTP 413），自动拆分为 2×2 原像素子块重试...`,
            );
            for (const subStep of subSteps) {
              if (signal?.aborted) return;
              await executeSingleStep(subStep, slotCtx);
            }
            return;
          }

          const isRetryableHttp =
            response.status === 429 || (response.status >= 500 && response.status < 600);

          if (isRetryableHttp && attempt < maxRetries) {
            retriedChunks += 1;
            emitProgress(
              phase,
              `${step.chunkLabel} 触发限流或服务繁忙（HTTP ${response.status}），正在进行第 ${attempt + 1} 次重试...`,
            );
            await sleepWithAbort(retryDelays[attempt], signal);
            continue;
          }
          throw new Error(redactSecrets(translated.message, sanitizedConfig.apiKey));
        }

        let responseJson: unknown;
        try {
          responseJson = await response.json();
        } catch {
          linked.cleanup();
          throw new Error('视觉接口返回了无法解析的响应内容（非 JSON）。');
        }
        linked.cleanup();
        if (signal?.aborted) return;

        rawText = extractAiVisionResponseText(sanitizedConfig.provider, responseJson);
        if (!rawText.trim()) {
          const blockReason = detectGeminiBlockReason(responseJson);
          if (blockReason) {
            throw new Error(`模型因安全策略拦截了该分块输出（${blockReason}）。`);
          }
          throw new Error('模型返回了空白结果，未能提取出地图 JSON。');
        }
        break;
      }

      if (signal?.aborted) return;

      const parsed = parseAiMapExtractResponse(rawText, options.worldBounds, {
        chunkBounds: !step.isMacro && !step.isRoadPass ? step.worldBounds : undefined,
      });
      let payload: AiMapExtractPayload;
      let warnings: string[];

      if (parsed.ok) {
        payload = parsed.payload;
        warnings = parsed.warnings;
      } else if (!step.isMacro && isExplicitEmptyMapJson(rawText)) {
        // An ocean/blank 1:1 chunk or an already-complete road-pass validly returned empty arrays
        payload = { realms: [], provinces: [], settlements: [], routes: [] };
        warnings = [
          step.isRoadPass
            ? `${step.chunkLabel} 未发现额外遗漏的跨分块路线。`
            : `${step.chunkLabel} 未发现可识别的势力、行省、城镇或路线（可能为海域或空白区域）。`,
        ];
      } else {
        throw new Error(parsed.error);
      }

      if (signal?.aborted) return;

      completedSteps += 1;
      activeChunkLabels.delete(step.chunkLabel);

      const chunkResult: AiAutoExtractionChunkResult = {
        stepIndex: step.stepIndex,
        totalSteps,
        chunkLabel: step.chunkLabel,
        isMacro: step.isMacro,
        isRoadPass: step.isRoadPass,
        chunkBounds: step.worldBounds,
        worldBounds: step.worldBounds,
        payload,
        rawText,
        warnings,
      };

      if (!slotCtx || slotCtx.canEmitImmediately()) {
        recordDiscoveredPayload(payload, step.stepIndex);
        options.onChunkResult?.(chunkResult);
      } else {
        slotCtx.buffer.push(chunkResult);
      }

      const provSeg =
        discoveredProvinceKeys.size > 0 ? ` / ${discoveredProvinceKeys.size} 行省` : '';
      emitProgress(
        step.isMacro && options.mode === 'hd-chunks' ? 'chunks' : phase,
        `已完成 ${step.chunkLabel}（${completedSteps}/${totalSteps}）· 已识别 ${discoveredRealmKeys.size} 势力${provSeg} / ${discoveredSettlementKeys.size} 城镇 / ${discoveredRouteKeys.size} 路线`,
      );
    } catch (stepErr) {
      activeChunkLabels.delete(step.chunkLabel);
      if (signal?.aborted || isAbortLikeError(stepErr)) {
        return;
      }
      const rawMessage =
        stepErr instanceof Error ? stepErr.message : translateAiVisionError(stepErr).message;
      const safeMessage = redactSecrets(rawMessage, sanitizedConfig.apiKey);
      const taggedError = `${step.chunkLabel}：${safeMessage}`;
      failedChunks += 1;
      lastError = taggedError;
      errors.push(taggedError);
      emitProgress(
        phase,
        `${step.chunkLabel} 识别失败（已跳过，继续处理其余分块）：${safeMessage}`,
      );
    } finally {
      activeChunkLabels.delete(step.chunkLabel);
    }
  };

  // Phase 1: Always execute Step 0 Macro Overview first
  await executeSingleStep(macroStep);
  macroRealmHintNames = [...discoveredRealmDisplayNames];

  // Phase 2: In `hd-chunks` mode, run 1:1 lossless chunks via bounded concurrency worker pool (1..3)
  // while emitting `onChunkResult` strictly in deterministic canonical row-major slot order
  // so forward vs reversed HTTP arrival order produces bit-identical merged geometries.
  if (options.mode === 'hd-chunks' && chunkSteps.length > 0 && !signal?.aborted) {
    const workerCount = Math.min(sanitizedConfig.concurrency, chunkSteps.length);
    let cursor = 0;
    let nextCommitSlot = 0;
    const settledSlots = new Map<number, AiAutoExtractionChunkResult[]>();

    const flushOrderedSlots = (): void => {
      while (nextCommitSlot < chunkSteps.length && settledSlots.has(nextCommitSlot)) {
        const buffered = settledSlots.get(nextCommitSlot)!;
        settledSlots.delete(nextCommitSlot);
        for (let i = 0; i < buffered.length; i += 1) {
          if (signal?.aborted) break;
          const res = buffered[i];
          recordDiscoveredPayload(res.payload, res.stepIndex);
          options.onChunkResult?.(res);
        }
        nextCommitSlot += 1;
      }
    };

    const runWorker = async (): Promise<void> => {
      while (!signal?.aborted) {
        const idx = cursor;
        if (idx >= chunkSteps.length) break;
        cursor += 1;
        const slotCtx: OrderedSlotContext = {
          slotIndex: idx,
          buffer: [],
          canEmitImmediately: () => idx === nextCommitSlot && slotCtx.buffer.length === 0,
        };
        await executeSingleStep(chunkSteps[idx], slotCtx);
        settledSlots.set(idx, slotCtx.buffer);
        flushOrderedSlots();
      }
    };

    const workers: Array<Promise<void>> = [];
    for (let w = 0; w < workerCount; w += 1) {
      workers.push(runWorker());
    }
    await Promise.all(workers);
    flushOrderedSlots();
  }

  // Phase 3: In `hd-chunks` mode, automatically append 1 global road-completion tracking pass
  // when >= 2 settlements have been discovered and not aborted (defaults to enabled).
  const roadPassEnabled = options.enableRoadPass !== false;
  if (
    options.mode === 'hd-chunks' &&
    roadPassEnabled &&
    !signal?.aborted &&
    discoveredSettlementCatalog.length >= 2
  ) {
    totalSteps += 1;
    const roadPassStep: PlannedExtractionStep = {
      stepIndex: nextDynamicStepIndex,
      chunkLabel: AI_ROAD_PASS_LABEL,
      isMacro: false,
      isRoadPass: true,
      cropPixelRect: [0, 0, safeW, safeH],
      worldBounds: options.worldBounds,
      maxOutputEdge: AI_MACRO_MAX_OUTPUT_EDGE,
      splitDepth: 0,
    };
    nextDynamicStepIndex += 1;
    await executeSingleStep(roadPassStep);
  }

  activeChunkLabels.clear();

  if (signal?.aborted) {
    emitProgress(
      'aborted',
      completedSteps > 0
        ? `已停止识图，完整保留已完成的 ${completedSteps}/${totalSteps} 块识别成果。`
        : '已取消 AI 全自动识图。',
    );
    return {
      status: 'aborted',
      completedSteps,
      totalSteps,
      failedSteps: failedChunks,
      discoveredRealms: discoveredRealmKeys.size,
      discoveredProvinces: discoveredProvinceKeys.size,
      discoveredSettlements: discoveredSettlementKeys.size,
      discoveredRoutes: discoveredRouteKeys.size,
      errors,
    };
  }

  if (failedChunks > 0) {
    const finalPhase: AiAutoExtractionProgress['phase'] =
      completedSteps > 0 ? 'completed' : 'error';
    emitProgress(
      finalPhase,
      completedSteps > 0
        ? `全自动识图部分完成：成功 ${completedSteps}/${totalSteps} 块，失败 ${failedChunks} 块（已保留全部成功识别成果）。`
        : `全自动识图未能完成（${failedChunks} 块均失败）：${lastError ?? '请检查配置与网络'}`,
    );
    return {
      status: 'partial_error',
      completedSteps,
      totalSteps,
      failedSteps: failedChunks,
      discoveredRealms: discoveredRealmKeys.size,
      discoveredProvinces: discoveredProvinceKeys.size,
      discoveredSettlements: discoveredSettlementKeys.size,
      discoveredRoutes: discoveredRouteKeys.size,
      errors,
    };
  }

  const finalProvSeg =
    discoveredProvinceKeys.size > 0 ? `、${discoveredProvinceKeys.size} 个行省` : '';
  emitProgress(
    'completed',
    `全自动识图完成！共完成 ${completedSteps}/${totalSteps} 块，提取 ${discoveredRealmKeys.size} 个势力${finalProvSeg}、${discoveredSettlementKeys.size} 座城镇、${discoveredRouteKeys.size} 条路线。`,
  );

  return {
    status: 'completed',
    completedSteps,
    totalSteps,
    failedSteps: 0,
    discoveredRealms: discoveredRealmKeys.size,
    discoveredProvinces: discoveredProvinceKeys.size,
    discoveredSettlements: discoveredSettlementKeys.size,
    discoveredRoutes: discoveredRouteKeys.size,
    errors: [],
  };
}

/* -------------------------------------------------------------------------- */
/* 8. Pure-Text AI Multi-Tier City Blueprint Planner (Shared Contract #114 ③) */
/* -------------------------------------------------------------------------- */

const DEFAULT_CITY_PLANNER_TIMEOUT_MS = 45_000;

function validateAiTextConfig(config: AiVisionProviderConfig | null | undefined): string | null {
  if (!config || typeof config !== 'object') {
    return '请先配置 AI 接口信息（API Key、模型名称与 Base URL）。';
  }
  const apiKey = typeof config.apiKey === 'string' ? config.apiKey.trim() : '';
  if (!apiKey) {
    return '请先填写 API Key（可在 AI 识图设置中保存一次，全站复用）。';
  }
  const model = typeof config.model === 'string' ? config.model.trim() : '';
  if (!model) {
    return '请先填写模型名称（如 gpt-4o / gemini-2.5-flash / deepseek-chat）。';
  }
  const provider: AiVisionProviderKind =
    config.provider === 'gemini' ? 'gemini' : 'openai-compatible';
  const rawBaseUrl = typeof config.baseUrl === 'string' ? config.baseUrl.trim() : '';

  if (provider === 'openai-compatible') {
    const urlErr = validateEndpointUrlSecurity(rawBaseUrl, true, 'Base URL');
    if (urlErr) return urlErr;
  } else if (rawBaseUrl) {
    const urlErr = validateEndpointUrlSecurity(
      rawBaseUrl,
      true,
      '自定义 Gemini 反代地址',
      '（或留空使用官方默认地址）',
    );
    if (urlErr) return urlErr;
  }

  return null;
}

/**
 * Builds an OpenAI-compatible pure-text Chat Completions HTTP request (`temperature: 0.3`).
 * Normalizes `/chat/completions` and passes the key strictly via `Authorization: Bearer`.
 */
export function buildOpenAiTextRequest(
  config: AiVisionProviderConfig,
  systemPrompt: string,
  userPrompt: string,
): AiVisionHttpRequest<Record<string, unknown>> {
  const url = normalizeOpenAiCompletionsUrl(config.baseUrl);
  const apiKey = config.apiKey.trim();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
  if (systemPrompt.trim()) {
    messages.push({ role: 'system', content: systemPrompt });
  }
  messages.push({ role: 'user', content: userPrompt });

  return {
    url,
    method: 'POST',
    headers,
    body: {
      model: config.model.trim() || DEFAULT_AI_VISION_CONFIG.model,
      temperature: 0.3,
      messages,
    },
  };
}

/**
 * Builds a Google Gemini native pure-text `generateContent` HTTP request (`temperature: 0.3`).
 * Always passes the API key strictly via `x-goog-api-key` header (NEVER in the URL query).
 */
export function buildGeminiTextRequest(
  config: AiVisionProviderConfig,
  systemPrompt: string,
  userPrompt: string,
): AiVisionHttpRequest<Record<string, unknown>> {
  let url = normalizeGeminiGenerateContentUrl(config.baseUrl, config.model);
  try {
    const parsedUrl = new URL(url);
    parsedUrl.searchParams.delete('key');
    parsedUrl.searchParams.delete('api_key');
    url = parsedUrl.toString();
  } catch {
    // Keep normalized URL if custom non-standard string
  }
  const apiKey = config.apiKey.trim();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers['x-goog-api-key'] = apiKey;
  }

  const body: Record<string, unknown> = {
    contents: [
      {
        role: 'user',
        parts: [{ text: userPrompt }],
      },
    ],
    generationConfig: {
      temperature: 0.3,
    },
  };

  if (systemPrompt.trim()) {
    body.systemInstruction = {
      parts: [{ text: systemPrompt }],
    };
  }

  return {
    url,
    method: 'POST',
    headers,
    body,
  };
}

function stripForbiddenKeysDeep(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenKeysDeep(item, depth + 1));
  }
  const clean: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    clean[key] = stripForbiddenKeysDeep(val, depth + 1);
  }
  return { ...clean };
}

function extractBalancedJsonObjectString(text: string): string | null {
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          return text.slice(start, i + 1);
        }
      }
    }
  }

  const fallbackStart = text.indexOf('{');
  const fallbackEnd = text.lastIndexOf('}');
  if (fallbackStart >= 0 && fallbackEnd > fallbackStart) {
    return text.slice(fallbackStart, fallbackEnd + 1);
  }
  return null;
}

function parseCityBlueprintJsonText(rawText: string): unknown | null {
  const withoutThink = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const candidates: string[] = [];

  const fenceRegex = /```(?:json|JSON)?\s*([\s\S]*?)```/g;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fenceRegex.exec(withoutThink)) !== null) {
    const inner = fenceMatch[1].trim();
    if (inner) candidates.push(inner);
  }
  candidates.push(withoutThink);

  for (const candidate of candidates) {
    const jsonSlice = extractBalancedJsonObjectString(candidate);
    if (!jsonSlice) continue;
    try {
      const parsed: unknown = JSON.parse(jsonSlice);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return stripForbiddenKeysDeep(parsed);
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function buildCityBlueprintPlannerPrompts(
  options: PlanCityBlueprintWithAiOptions,
): { systemPrompt: string; userPrompt: string } {
  const stackModes = ALL_CITY_STACK_MODES.join(' | ');
  const morphologies = ALL_CITY_MORPHOLOGIES.join(' | ');
  const wallRingsList = ALL_CITY_WALL_RING_COUNTS.join(' | ');
  const waterModes = ALL_CITY_WATER_FEATURE_MODES.join(' | ');
  const scaleTiers = ALL_CITY_SCALE_TIERS.join(' | ');
  const prosperityTiers = ALL_CITY_PROSPERITY_TIERS.join(' | ');
  const ringHints = ALL_CITY_LANDMARK_RING_HINTS.join(' | ');
  const landmarkCategories = ALL_CITY_LANDMARK_CATEGORIES.join(' | ');

  const systemPrompt = [
    '你是资深架空世界与 TRPG 跑团城池建筑规划师。请将用户的城池自然语言描述或世界书设定，整理并适度扩写为严格合法的 JSON 格式《多形态/多环/多层城池蓝图（CityBlueprintSpec）》。',
    '',
    '【严格 JSON 结构要求】只输出一个纯 JSON 对象，不要附加任何解释或 Markdown 前后缀：',
    '{',
    '  "title": "城池中文名",',
    `  "stackMode": "${stackModes} 三选一（single=单层平铺；tiered_citadel=阶梯多层塔城，逐层向内收窄抬升；stacked_decks=同宽叠层巨构如上下城）",`,
    `  "morphology": "${morphologies} 九选一（haussmann_baroque=巴黎式大道、japanese_castletown=日式城下町、soviet_mikrorayon=苏式微区、modern_metropolis=现代都会、organic_medieval=中世纪有机古城；imperial_grid=东方长安/罗马棋盘帝都；river_metropolis=穿城大河都城；crescent_harbor=弯月海湾港都；canal_venice=纵横运河水城）",`,
    `  "wallRings": ${wallRingsList}（数字 0=无城墙开放；1=单环城墙；2=外城+内城双重城墙；3=外郭+内城+宫城三重城墙）`,
    `  "waterFeatureMode": "${waterModes} 七选一（auto=自动；none=无水；through_river=穿城大河；river_island=河心岛分流；canal_network=纵横运河网；coastal_harbor=弯月海湾；moat_ring=环形护城河）",`,
    `  "cityScale": "${scaleTiers} 三选一（town=小镇；grand_city=大城；megacity=巨都/大帝都）",`,
    `  "prosperity": "${prosperityTiers} 三选一（quiet=清幽；bustling=繁华；metropolis=寸土寸金超高密度）",`,
    '  "tiers": [',
    '    {',
    '      "id": "floor-1f（或 floor-2f / floor-3f / floor-b1 等唯一短 ID）",',
    '      "zIndex": 0,',
    '      "label": "王都一层·外城平民区",',
    '      "shortCode": "1F",',
    '      "role": "outer | commercial | citadel | underworld | deck",',
    '      "radiusRatio": 1.0,',
    '      "description": "一句话说明该层氛围与职能"',
    '    }',
    '  ],',
    '  "landmarks": [',
    '    {',
    '      "id": "lm-1",',
    '      "name": "炼金术师公会",',
    `      "category": "${landmarkCategories} 十六选一",`,
    '      "tierId": "对应 tiers 中的某个 id",',
    '      "size": "monumental | large | medium | small",',
    '      "districtHint": "core | commercial | residential | workshop | waterfront | gate | underworld",',
    `      "ringHint": "${ringHints}（可选：双重/三重城墙时标明该地标归属 outer=外城 / middle=中郭 / inner=内城 / palace=宫城）",`,
    '      "summary": "一句20~50字生动有画面感的跑团场景简介，方便主持人直接带团"',
    '    }',
    '  ],',
    '  "namedStreets": [',
    '    {',
    '      "id": "st-1",',
    '      "name": "白银商业大道",',
    '      "tierId": "对应 tiers 中的某个 id",',
    '      "kind": "arterial | street | alley | rail | dirt_path",',
    '      "summary": "一句话街道风貌"',
    '    }',
    '  ]',
    '}',
    '',
    '【规划准则】',
    '1. 忠实保留用户点名的每一个楼层、环带（外城/内城/宫城）、建筑与街道。如果用户写了数量词（如“三家旅店”“两座酒馆”），务必展开为对应数量的独立地标并起各具特色的雅致名称。',
    '2. 主地表/底层 zIndex 必须为 0（shortCode 为 "1F"），地上高层依次为 1、2、3…（2F、3F…），地下暗渠/黑市层为 -1、-2（B1、B2）。注意区分“垂直多层（tiered_citadel / stacked_decks）”与“水平多环城墙（wallRings: 2 | 3）”，二者可以自由组合。',
    '3. tiered_citadel 模式下，1F radiusRatio=1.0，上层逐层向内收窄（如 2F≈0.72，3F≈0.48）。',
    '4. 若包含任何海港/码头（category="harbor"），务必设置合适的水系模式（coastal_harbor / through_river / river_island / canal_network），绝不可设成无水旱港。',
    '5. 可以在忠实原意的基础上，为缺少建筑的楼层或环带自然补足 1~3 处契合氛围的 RPG 特色地标与 1~2 条命名主街，每处地标必须写出 1 句生动跑团简介。',
  ].join('\n');

  const ctx = options.context;
  const userLines: string[] = [];
  if (ctx?.cityName?.trim()) {
    userLines.push(`【城池名称】${ctx.cityName.trim()}`);
  }
  if (ctx?.settlementKind) {
    userLines.push(`【聚落规模类型】${ctx.settlementKind}`);
  }
  if (ctx?.preferredStackMode) {
    userLines.push(`【用户倾向的立体形态】${ctx.preferredStackMode}`);
  }
  if (ctx?.preferredMorphology) {
    userLines.push(`【用户倾向的城市骨架】${ctx.preferredMorphology}`);
  }
  if (ctx?.preferredWallRings !== undefined) {
    userLines.push(`【用户倾向的平面城墙环数】${ctx.preferredWallRings}`);
  }
  if (ctx?.preferredWaterFeatureMode) {
    userLines.push(`【用户倾向的水系格局】${ctx.preferredWaterFeatureMode}`);
  }
  if (ctx?.preferredCityScale) {
    userLines.push(`【用户倾向的城池尺度】${ctx.preferredCityScale}`);
  }
  if (ctx?.preferredProsperity) {
    userLines.push(`【用户倾向的繁华密度】${ctx.preferredProsperity}`);
  }
  if (ctx?.existingAnchorsSummary && ctx.existingAnchorsSummary.length > 0) {
    userLines.push(`【承接的外部父图路口】${ctx.existingAnchorsSummary.join('、')}`);
  }
  if (ctx?.worldbookExcerpt?.trim()) {
    const excerpt = ctx.worldbookExcerpt.trim().slice(0, MAX_CITY_PLANNER_WORLDBOOK_CHARS);
    userLines.push(`【世界书设定参考片段】\n${excerpt}`);
  }
  if (options.promptText.trim()) {
    userLines.push(`【用户城池构想描述】\n${options.promptText.trim()}`);
  }
  userLines.push('请严格输出上述格式的单个 JSON 对象。');

  return {
    systemPrompt,
    userPrompt: userLines.join('\n\n'),
  };
}

/**
 * Sends a single lightweight pure-text AI request (reusing existing BYOK `AiVisionProviderConfig`)
 * to expand natural-language city ideas or worldbook excerpts into a validated `CityBlueprintSpec`.
 * Never leaks API keys in errors or returned blueprint objects.
 */
export async function planCityBlueprintWithAi(
  options: PlanCityBlueprintWithAiOptions,
): Promise<PlanCityBlueprintWithAiResult> {
  const sanitized = sanitizeConfigObject(options.config);
  const validationError = validateAiTextConfig(sanitized);
  if (validationError) {
    return {
      ok: false,
      latencyMs: 0,
      message: validationError,
      errorKind: 'invalid_config',
    };
  }

  const trimmedPrompt = typeof options.promptText === 'string' ? options.promptText.trim() : '';
  const trimmedExcerpt =
    typeof options.context?.worldbookExcerpt === 'string'
      ? options.context.worldbookExcerpt.trim()
      : '';
  if (!trimmedPrompt && !trimmedExcerpt) {
    return {
      ok: false,
      latencyMs: 0,
      message: '请先输入城池设想描述，或导入世界书片段后再让 AI 规划。',
      errorKind: 'invalid_config',
    };
  }

  if (options.signal?.aborted) {
    return {
      ok: false,
      latencyMs: 0,
      message: '已取消 AI 城池规划。',
      errorKind: 'network',
    };
  }

  const fetchFn =
    options.fetchImpl ??
    (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchFn) {
    return {
      ok: false,
      latencyMs: 0,
      message: '当前运行环境不支持 fetch 网络请求，请改用「本地秒解析（0 费用）」。',
      errorKind: 'network',
    };
  }

  const { systemPrompt, userPrompt } = buildCityBlueprintPlannerPrompts(options);
  const req =
    sanitized.provider === 'gemini'
      ? buildGeminiTextRequest(sanitized, systemPrompt, userPrompt)
      : buildOpenAiTextRequest(sanitized, systemPrompt, userPrompt);

  const startedAt = nowMs();
  const linked = createLinkedTimeoutSignal(
    options.signal,
    options.timeoutMs ?? DEFAULT_CITY_PLANNER_TIMEOUT_MS,
  );

  try {
    const response = await fetchFn(req.url, {
      method: req.method,
      headers: req.headers,
      body: JSON.stringify(req.body),
      signal: linked.signal,
    });
    const latencyMs = Math.max(0, Math.round(nowMs() - startedAt));

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      const translated = translateAiVisionError(null, response.status, bodyText);
      return {
        ok: false,
        latencyMs,
        message: redactSecrets(translated.message, sanitized.apiKey),
        errorKind: translated.errorKind,
      };
    }

    let parsedEnvelope: unknown;
    try {
      parsedEnvelope = await response.json();
    } catch {
      return {
        ok: false,
        latencyMs,
        message: 'AI 接口返回了非 JSON 响应（可能 Base URL 填成了网页地址），请检查接口设置。',
        errorKind: 'unknown',
      };
    }

    const rawText = extractAiVisionResponseText(sanitized.provider, parsedEnvelope);
    if (!rawText.trim()) {
      const blockReason = detectGeminiBlockReason(parsedEnvelope);
      if (blockReason) {
        return {
          ok: false,
          latencyMs,
          message: `模型因安全策略拦截了本次城池规划输出（${blockReason}），可调整措辞重试或改用本地秒解析。`,
          errorKind: 'unknown',
        };
      }
      return {
        ok: false,
        latencyMs,
        message: 'AI 返回了空白内容，未能生成城池蓝图，请重试或改用本地秒解析。',
        errorKind: 'unknown',
      };
    }

    const extractedObj = parseCityBlueprintJsonText(rawText);
    if (!extractedObj) {
      return {
        ok: false,
        latencyMs,
        message: 'AI 回复中未找到可解析的城池蓝图 JSON，请重试或改用「本地秒解析（0 费用）」。',
        errorKind: 'unknown',
      };
    }

    const normalized = normalizeCityBlueprintSpec(extractedObj, {
      title: options.context?.cityName,
      settlementKind: options.context?.settlementKind,
    });

    const blueprint: CityBlueprintSpec = {
      ...normalized,
      ...(trimmedPrompt ? { rawPrompt: trimmedPrompt } : {}),
    };

    return {
      ok: true,
      blueprint,
      latencyMs,
      message: `AI 已规划 ${blueprint.tiers.length} 层、${blueprint.landmarks.length} 处地标与 ${blueprint.namedStreets.length} 条命名街道（耗时 ${latencyMs} ms）。`,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(nowMs() - startedAt));
    if (options.signal?.aborted) {
      return {
        ok: false,
        latencyMs,
        message: '已取消 AI 城池规划。',
        errorKind: 'network',
      };
    }
    if (linked.didTimeout()) {
      return {
        ok: false,
        latencyMs,
        message: 'AI 城池规划请求超时，请检查网络或代理设置后重试。',
        errorKind: 'network',
      };
    }
    const translated = translateAiVisionError(err);
    return {
      ok: false,
      latencyMs,
      message: redactSecrets(translated.message, sanitized.apiKey),
      errorKind: translated.errorKind,
    };
  } finally {
    linked.cleanup();
  }
}

/* -------------------------------------------------------------------------- */
/* 9. Auto AI Natural Geography Extraction (`runAutoAiGeographyExtraction`)   */
/* -------------------------------------------------------------------------- */

export interface AiGeographyExtractionProgress {
  phase: 'preparing' | 'requesting' | 'parsing' | 'completed' | 'aborted' | 'error';
  message: string;
}

export interface RunAutoAiGeographyExtractionOptions {
  sourceImage: CanvasImageSource;
  sourceWidth: number;
  sourceHeight: number;
  worldBounds: BBox;
  worldbookContext?: string;
  extraInstructions?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** Optional offline/test hook bypassing browser Canvas rendering. */
  imageRenderer?: AiStepImageRenderer;
  onProgress?: (progress: AiGeographyExtractionProgress) => void;
  requestTimeoutMs?: number;
  maxImageBytes?: number;
  retryDelaysMs?: readonly number[];
}

export interface RunAutoAiGeographyExtractionResult {
  ok: boolean;
  aborted?: boolean;
  payload?: AiGeographyExtractPayload;
  sculptInput?: GeographySculptInput;
  rawText?: string;
  warnings: string[];
  latencyMs: number;
  message: string;
  errorKind?: AiVisionErrorKind;
}

/**
 * Runs a single anti-413 JPEG (`<= 4.5 MiB`) BYOK Vision AI request to extract natural
 * geography (macro slope, elevation anchors, biome zones, rivers, lakes) from the active
 * backdrop image. Strictly non-destructive: NEVER modifies realms, provinces, or settlements.
 */
export async function runAutoAiGeographyExtraction(
  config: AiVisionProviderConfig,
  options: RunAutoAiGeographyExtractionOptions,
): Promise<RunAutoAiGeographyExtractionResult> {
  const sanitized = sanitizeConfigObject(config);
  const signal = options.signal;
  const startedAt = nowMs();

  if (signal?.aborted) {
    options.onProgress?.({ phase: 'aborted', message: '已取消 AI 自然地理提取。' });
    return {
      ok: false,
      aborted: true,
      warnings: [],
      latencyMs: 0,
      message: '已取消 AI 自然地理提取。',
    };
  }

  const validationError = validateAiVisionConfig(sanitized);
  if (validationError) {
    options.onProgress?.({ phase: 'error', message: validationError });
    return {
      ok: false,
      warnings: [],
      latencyMs: 0,
      message: validationError,
      errorKind: 'invalid_config',
    };
  }

  const fetchFn =
    options.fetchImpl ??
    (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchFn) {
    const noFetchMsg = '当前运行环境不支持 fetch 网络请求，无法执行 AI 自然地理提取。';
    options.onProgress?.({ phase: 'error', message: noFetchMsg });
    return {
      ok: false,
      warnings: [],
      latencyMs: 0,
      message: noFetchMsg,
      errorKind: 'network',
    };
  }

  const safeW = Math.max(1, Math.round(Number.isFinite(options.sourceWidth) ? options.sourceWidth : 1));
  const safeH = Math.max(1, Math.round(Number.isFinite(options.sourceHeight) ? options.sourceHeight : 1));
  const maxImageBytes =
    typeof options.maxImageBytes === 'number' &&
    Number.isFinite(options.maxImageBytes) &&
    options.maxImageBytes > 0
      ? options.maxImageBytes
      : AI_VISION_MAX_IMAGE_BYTES;
  const retryDelays =
    options.retryDelaysMs && options.retryDelaysMs.length > 0
      ? options.retryDelaysMs
      : DEFAULT_RETRY_DELAYS_MS;
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;

  try {
    options.onProgress?.({
      phase: 'preparing',
      message: '正在生成带全局坐标尺的 JPEG 地形参考图（<= 4.5 MiB）...',
    });

    let imagePayload: AiStepImagePayload & { byteLength: number };
    if (options.imageRenderer) {
      const rendered = await options.imageRenderer({
        stepIndex: 0,
        totalSteps: 1,
        chunkLabel: '自然地理提取',
        isMacro: true,
        cropPixelRect: [0, 0, safeW, safeH],
        worldBounds: options.worldBounds,
        maxOutputEdge: AI_MACRO_MAX_OUTPUT_EDGE,
        mimeType: DEFAULT_AI_DIRECT_MIME_TYPE,
        quality: DEFAULT_AI_DIRECT_QUALITY,
        maxBytes: maxImageBytes,
        splitDepth: 0,
      });
      imagePayload = await normalizeStepImage(rendered);
    } else {
      const blob = await renderRuledReferenceImage(
        options.sourceImage,
        safeW,
        safeH,
        [0, 0, safeW, safeH],
        options.worldBounds,
        {
          title: '自然地理与等高线提取',
          maxOutputEdge: AI_MACRO_MAX_OUTPUT_EDGE,
          mimeType: DEFAULT_AI_DIRECT_MIME_TYPE,
          quality: DEFAULT_AI_DIRECT_QUALITY,
          maxBytes: maxImageBytes,
        },
      );
      const encoded = await blobToBase64DataUrl(blob);
      imagePayload = {
        ...encoded,
        byteLength: blob.size,
      };
    }

    if (signal?.aborted) {
      options.onProgress?.({ phase: 'aborted', message: '已取消 AI 自然地理提取。' });
      return {
        ok: false,
        aborted: true,
        warnings: [],
        latencyMs: Math.max(0, Math.round(nowMs() - startedAt)),
        message: '已取消 AI 自然地理提取。',
      };
    }

    const prompt = buildAiGeographyExtractionPrompt({
      worldBounds: options.worldBounds,
      worldbookContext: options.worldbookContext,
      extraInstructions: options.extraInstructions,
    });

    const req =
      sanitized.provider === 'gemini'
        ? buildGeminiVisionRequest(
            sanitized,
            imagePayload.base64,
            imagePayload.mimeType,
            prompt,
          )
        : buildOpenAiVisionRequest(sanitized, imagePayload.dataUrl, prompt);

    const serializedBody = JSON.stringify(req.body);
    const uploadPayloadBytes = Math.max(imagePayload.byteLength, serializedBody.length);

    options.onProgress?.({
      phase: 'requesting',
      message: '正在请求视觉 AI 识别山脉、高原、海域、植被与河湖走向...',
    });

    let rawText = '';
    const maxRetries = retryDelays.length;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (signal?.aborted) {
        options.onProgress?.({ phase: 'aborted', message: '已取消 AI 自然地理提取。' });
        return {
          ok: false,
          aborted: true,
          warnings: [],
          latencyMs: Math.max(0, Math.round(nowMs() - startedAt)),
          message: '已取消 AI 自然地理提取。',
        };
      }

      const linked = createLinkedTimeoutSignal(signal, timeoutMs);
      let response: Response;
      try {
        response = await fetchFn(req.url, {
          method: req.method,
          headers: req.headers,
          body: serializedBody,
          signal: linked.signal,
        });
      } catch (fetchErr) {
        const timedOut = linked.didTimeout();
        linked.cleanup();
        if (signal?.aborted) {
          options.onProgress?.({ phase: 'aborted', message: '已取消 AI 自然地理提取。' });
          return {
            ok: false,
            aborted: true,
            warnings: [],
            latencyMs: Math.max(0, Math.round(nowMs() - startedAt)),
            message: '已取消 AI 自然地理提取。',
          };
        }
        const translated = timedOut
          ? {
              errorKind: 'network' as const,
              message: 'AI 自然地理提取请求超时，请检查网络或代理设置后重试。',
              retryable: true,
            }
          : translateAiVisionError(fetchErr, undefined, undefined, {
              payloadBytes: uploadPayloadBytes,
            });
        if (translated.retryable && attempt < maxRetries) {
          options.onProgress?.({
            phase: 'requesting',
            message: `网络波动，正在进行第 ${attempt + 1} 次自动重试...`,
          });
          await sleepWithAbort(retryDelays[attempt], signal);
          continue;
        }
        const safeMsg = redactSecrets(translated.message, sanitized.apiKey);
        options.onProgress?.({ phase: 'error', message: safeMsg });
        return {
          ok: false,
          warnings: [],
          latencyMs: Math.max(0, Math.round(nowMs() - startedAt)),
          message: safeMsg,
          errorKind: translated.errorKind,
        };
      }

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        linked.cleanup();
        const translated = translateAiVisionError(null, response.status, bodyText, {
          payloadBytes: uploadPayloadBytes,
        });
        const isRetryableHttp =
          response.status === 429 || (response.status >= 500 && response.status < 600);
        if (isRetryableHttp && attempt < maxRetries) {
          options.onProgress?.({
            phase: 'requesting',
            message: `接口繁忙（HTTP ${response.status}），正在进行第 ${attempt + 1} 次自动重试...`,
          });
          await sleepWithAbort(retryDelays[attempt], signal);
          continue;
        }
        const safeMsg = redactSecrets(translated.message, sanitized.apiKey);
        options.onProgress?.({ phase: 'error', message: safeMsg });
        return {
          ok: false,
          warnings: [],
          latencyMs: Math.max(0, Math.round(nowMs() - startedAt)),
          message: safeMsg,
          errorKind: translated.errorKind,
        };
      }

      let responseJson: unknown;
      try {
        responseJson = await response.json();
      } catch {
        linked.cleanup();
        const msg = '视觉接口返回了无法解析的非 JSON 响应。';
        options.onProgress?.({ phase: 'error', message: msg });
        return {
          ok: false,
          warnings: [],
          latencyMs: Math.max(0, Math.round(nowMs() - startedAt)),
          message: msg,
          errorKind: 'unknown',
        };
      }
      linked.cleanup();

      rawText = extractAiVisionResponseText(sanitized.provider, responseJson);
      if (!rawText.trim()) {
        const blockReason = detectGeminiBlockReason(responseJson);
        const msg = blockReason
          ? `模型因安全策略拦截了本次自然地理输出（${blockReason}）。`
          : '视觉 AI 返回了空白结果，未能提取出自然地理 JSON。';
        options.onProgress?.({ phase: 'error', message: msg });
        return {
          ok: false,
          warnings: [],
          latencyMs: Math.max(0, Math.round(nowMs() - startedAt)),
          message: msg,
          errorKind: 'unknown',
        };
      }
      break;
    }

    if (signal?.aborted) {
      options.onProgress?.({ phase: 'aborted', message: '已取消 AI 自然地理提取。' });
      return {
        ok: false,
        aborted: true,
        warnings: [],
        latencyMs: Math.max(0, Math.round(nowMs() - startedAt)),
        message: '已取消 AI 自然地理提取。',
      };
    }

    options.onProgress?.({ phase: 'parsing', message: '正在解析自然地理特征与雕刻方案...' });
    const parsed = parseAiGeographyExtractResponse(rawText, options.worldBounds);
    const latencyMs = Math.max(0, Math.round(nowMs() - startedAt));

    if (!parsed.ok) {
      options.onProgress?.({ phase: 'error', message: parsed.error });
      return {
        ok: false,
        rawText,
        warnings: parsed.warnings,
        latencyMs,
        message: parsed.error,
        errorKind: 'unknown',
      };
    }

    const sculptInput = planAiGeographySculptInput(parsed.payload, options.worldBounds);
    const { elevationAnchorCount, biomeZoneCount, riverCount, lakeCount } = parsed.stats;
    const summaryMsg = `AI 已提取 ${elevationAnchorCount} 处高程地貌、${biomeZoneCount} 个植被生态区、${riverCount} 条河流、${lakeCount} 处湖泊（耗时 ${latencyMs} ms）。`;
    options.onProgress?.({ phase: 'completed', message: summaryMsg });

    return {
      ok: true,
      payload: parsed.payload,
      sculptInput,
      rawText,
      warnings: parsed.warnings,
      latencyMs,
      message: summaryMsg,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(nowMs() - startedAt));
    if (signal?.aborted || isAbortLikeError(err)) {
      options.onProgress?.({ phase: 'aborted', message: '已取消 AI 自然地理提取。' });
      return {
        ok: false,
        aborted: true,
        warnings: [],
        latencyMs,
        message: '已取消 AI 自然地理提取。',
      };
    }
    const rawMsg = err instanceof Error ? err.message : translateAiVisionError(err).message;
    const safeMsg = redactSecrets(rawMsg, sanitized.apiKey);
    options.onProgress?.({ phase: 'error', message: safeMsg });
    return {
      ok: false,
      warnings: [],
      latencyMs,
      message: safeMsg,
      errorKind: 'unknown',
    };
  }
}
