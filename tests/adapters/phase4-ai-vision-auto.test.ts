/**
 * World Map Studio — Phase 4 Pure-Browser BYOK Vision AI Client & Full-Auto Pipeline Tests
 *
 * Covers Shared Contract #88 ② 100% offline (Node / Vitest, zero real network or Canvas):
 *  1. Isolated localStorage BYOK persistence (`loadAiVisionConfig`, `saveAiVisionConfig`,
 *     `clearAiVisionConfig`, `AI_VISION_STORAGE_KEY`, `concurrency` clamping to `1..3`).
 *  2. Request builders (`buildOpenAiVisionRequest` without duplicating `/chat/completions` &
 *     `detail: 'high'`; `buildGeminiVisionRequest` default/proxy URLs, `x-goog-api-key` header only,
 *     never in URL query, `inline_data` payload).
 *  3. Plain-language error translation & connectivity probe (`translateAiVisionError`,
 *     `testAiVisionConnection`: `invalid_config`, `401/403 -> auth`, `429 -> rate_limit`,
 *     vision-unsupported `400 -> model_unsupported`, `TypeError: Failed to fetch -> cors`,
 *     timeout -> `network`, and API key redaction).
 *  4. Worldbook place-name extraction (`extractKnownPlacesFromWorldbookText`: SillyTavern
 *     `{ entries: {...} }` map & array, noise filtering for `[系统]`/`规则`/`状态栏`,
 *     generic JSON arrays, plain text `.txt`, deduplication).
 *  5. Full-auto extraction pipeline (`runAutoAiMapExtraction`):
 *     - `'macro'` single-step mode and `'hd-chunks'` (Step 0 macro -> concurrent 1:1 lossless chunks
 *       with peak concurrency <= `config.concurrency`, `429` exponential backoff retry -> success,
 *       per-chunk streaming `onChunkResult` & `onProgress`);
 *     - `AbortSignal` mid-run cancellation stopping further dispatch & preserving completed chunks;
 *     - Streaming incremental dedup merge via `planAiExtractMergeMutations` + `applyMutation` +
 *       single-step `createUndoManager.undo()`;
 *     - Strict zero-leak API key assertion across `MapDocumentV1` JSON, `mapDocumentToBaseMap`,
 *       `.worldmap.zip` raw bytes + unpacked JSON, and `doc.timeline.eventLog`.
 */

import { describe, expect, it } from 'vitest';
import {
  AI_MACRO_MAX_OUTPUT_EDGE,
  AI_VISION_PROFILES_STORAGE_KEY,
  AI_VISION_STORAGE_KEY,
  DEFAULT_AI_VISION_CONFIG,
  DEFAULT_GEMINI_BASE_URL,
  buildAiVisionModelsRequest,
  buildGeminiVisionRequest,
  buildOpenAiVisionRequest,
  clearAiVisionConfig,
  clearAllSavedAiVisionProfiles,
  deleteSavedAiVisionProfile,
  extractKnownPlacesFromWorldbookText,
  fetchAiVisionModels,
  loadAiVisionConfig,
  loadSavedAiVisionProfiles,
  packWorldMapZip,
  planAiExtractMergeMutations,
  planAiLosslessGridChunks,
  runAutoAiMapExtraction,
  saveAiVisionConfig,
  saveAiVisionProfile,
  testAiVisionConnection,
  translateAiVisionError,
  unpackWorldMapZip,
  type AiAutoExtractionChunkResult,
  type AiAutoExtractionProgress,
  type AiStepImageRenderRequest,
  type AiVisionProviderConfig,
  type AiVisionStorageLike,
} from '../../src/adapters';
import { mapDocumentToBaseMap, validateBaseMapDocument } from '../../src/bridge';
import {
  applyMutation,
  buildRenderScene,
  createAtlasManifest,
  createUndoManager,
  generateDocument,
} from '../../src/engine';
import {
  serializeDocument,
  validateDocument,
  type BBox,
  type MapDocumentV1,
  type SingleWorldMutation,
} from '../../src/schema';

/* -------------------------------------------------------------------------- */
/* Offline Test Helpers (Mock Storage, Mock Fetch Responses, Synthetic Map)   */
/* -------------------------------------------------------------------------- */

const MOCK_OPENAI_KEY = 'mock-byok-vision-token-alpha';
const MOCK_GEMINI_KEY = 'mock-gemini-vision-token-beta';
const MOCK_RELAY_BASE_URL = 'https://mock-vision-relay.example.test/v1';

// Valid tiny 1x1 PNG base64 string for offline imageRenderer mock
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function createMockStorage(): AiVisionStorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem(key: string): string | null {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    setItem(key: string, value: string): void {
      store.set(key, value);
    },
    removeItem(key: string): void {
      store.delete(key);
    },
  };
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeOpenAiOkResponse(content: string): Response {
  return makeJsonResponse({
    id: 'chatcmpl-mock',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
      },
    ],
  });
}

function makeGeminiOkResponse(text: string): Response {
  return makeJsonResponse({
    candidates: [
      {
        content: {
          role: 'model',
          parts: [{ text }],
        },
        finishReason: 'STOP',
      },
    ],
  });
}

function createCleanAutoBackdropDoc(seed = 'phase4-ai-auto'): MapDocumentV1 {
  const doc = generateDocument(seed, {
    template: 'blank-ocean',
    cellCount: 400,
    realmCount: 0,
    settlementDensity: 0,
  });
  doc.view.themeId = 'tracing-overlay';
  doc.view.backdrop = {
    assetId: 'bd_ai_auto_8k',
    hash: 'c'.repeat(64),
    mimeType: 'image/png',
    width: 8000,
    height: 5000,
    byteSize: 6_400_000,
    opacity: 1,
    brightness: 1,
    bounds: [0, 0, 1600, 1000],
  };
  return doc;
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* -------------------------------------------------------------------------- */
/* Test Suite                                                                 */
/* -------------------------------------------------------------------------- */

describe('Phase 4 Task 2: Pure-Browser BYOK Vision AI Client & Full-Auto Extraction Pipeline', () => {
  it('persists, clamps concurrency (1..3), and clears BYOK config strictly under AI_VISION_STORAGE_KEY', () => {
    const storage = createMockStorage();

    // Empty storage yields default config
    expect(loadAiVisionConfig(storage)).toEqual(DEFAULT_AI_VISION_CONFIG);
    expect(AI_VISION_STORAGE_KEY).toBe('wms.byok.aiVisionConfig.v1');

    // Clamp high concurrency (> 3 -> 3)
    const savedHigh = saveAiVisionConfig(
      {
        provider: 'openai-compatible',
        baseUrl: `  ${MOCK_RELAY_BASE_URL}  `,
        apiKey: `  ${MOCK_OPENAI_KEY}  `,
        model: '  gpt-4o  ',
        concurrency: 9,
      },
      storage,
    );
    expect(savedHigh).toBe(true);
    expect(storage.store.has(AI_VISION_STORAGE_KEY)).toBe(true);
    expect(storage.store.size).toBe(1);

    const loadedHigh = loadAiVisionConfig(storage);
    expect(loadedHigh).toEqual({
      provider: 'openai-compatible',
      baseUrl: MOCK_RELAY_BASE_URL,
      apiKey: MOCK_OPENAI_KEY,
      model: 'gpt-4o',
      concurrency: 3,
    });

    // Clamp low concurrency (< 1 -> 1) and preserve gemini provider
    saveAiVisionConfig(
      {
        provider: 'gemini',
        baseUrl: '',
        apiKey: MOCK_GEMINI_KEY,
        model: 'gemini-2.5-flash',
        concurrency: 0,
      },
      storage,
    );
    expect(loadAiVisionConfig(storage).concurrency).toBe(1);
    expect(loadAiVisionConfig(storage).provider).toBe('gemini');

    // Clamp NaN concurrency -> default (2)
    saveAiVisionConfig(
      {
        provider: 'openai-compatible',
        baseUrl: MOCK_RELAY_BASE_URL,
        apiKey: MOCK_OPENAI_KEY,
        model: 'gpt-4o',
        concurrency: Number.NaN,
      },
      storage,
    );
    expect(loadAiVisionConfig(storage).concurrency).toBe(DEFAULT_AI_VISION_CONFIG.concurrency);

    // Clear restores default config cleanly
    expect(clearAiVisionConfig(storage)).toBe(true);
    expect(storage.store.has(AI_VISION_STORAGE_KEY)).toBe(false);
    expect(loadAiVisionConfig(storage)).toEqual(DEFAULT_AI_VISION_CONFIG);

    // Null / throwing storage degrades gracefully without throwing
    expect(loadAiVisionConfig(null)).toEqual(DEFAULT_AI_VISION_CONFIG);
    expect(saveAiVisionConfig(DEFAULT_AI_VISION_CONFIG, null)).toBe(false);
    expect(clearAiVisionConfig(null)).toBe(false);
  });

  it('builds OpenAI-compatible and Google Gemini native vision requests accurately without leaking Gemini key in URL', () => {
    const imgDataUrl = `data:image/png;base64,${TINY_PNG_B64}`;
    const prompt = '请提取地图势力、城镇和路线 JSON。';

    // 1. OpenAI-compatible: strips trailing slashes without duplicating /chat/completions
    const reqTrailingSlash = buildOpenAiVisionRequest(
      {
        provider: 'openai-compatible',
        baseUrl: `${MOCK_RELAY_BASE_URL}///`,
        apiKey: MOCK_OPENAI_KEY,
        model: 'gpt-4o',
        concurrency: 2,
      },
      imgDataUrl,
      prompt,
    );
    expect(reqTrailingSlash.url).toBe(`${MOCK_RELAY_BASE_URL}/chat/completions`);
    expect(reqTrailingSlash.method).toBe('POST');
    expect(reqTrailingSlash.headers.Authorization).toBe(`Bearer ${MOCK_OPENAI_KEY}`);
    expect(reqTrailingSlash.body.model).toBe('gpt-4o');
    expect(reqTrailingSlash.body.temperature).toBe(0.1);
    const openAiContent = reqTrailingSlash.body.messages[0].content;
    expect(openAiContent[0]).toEqual({ type: 'text', text: prompt });
    expect(openAiContent[1]).toEqual({
      type: 'image_url',
      image_url: {
        url: imgDataUrl,
        detail: 'high',
      },
    });

    // Already ends with /chat/completions/ -> never duplicates
    const reqAlreadyComplete = buildOpenAiVisionRequest(
      {
        provider: 'openai-compatible',
        baseUrl: `${MOCK_RELAY_BASE_URL}/chat/completions/`,
        apiKey: MOCK_OPENAI_KEY,
        model: 'gpt-4o',
        concurrency: 2,
      },
      imgDataUrl,
      prompt,
    );
    expect(reqAlreadyComplete.url).toBe(`${MOCK_RELAY_BASE_URL}/chat/completions`);

    // 2. Google Gemini native: default official endpoint + custom proxy, key ONLY in header
    const geminiDefault = buildGeminiVisionRequest(
      {
        provider: 'gemini',
        baseUrl: '',
        apiKey: MOCK_GEMINI_KEY,
        model: 'gemini-2.5-flash',
        concurrency: 2,
      },
      imgDataUrl,
      'image/png',
      prompt,
    );
    expect(geminiDefault.url).toBe(
      `${DEFAULT_GEMINI_BASE_URL}/models/gemini-2.5-flash:generateContent`,
    );
    expect(geminiDefault.url).not.toContain(MOCK_GEMINI_KEY);
    expect(geminiDefault.url).not.toContain('key=');
    expect(geminiDefault.headers['x-goog-api-key']).toBe(MOCK_GEMINI_KEY);
    expect(geminiDefault.body.contents[0].parts[0]).toEqual({ text: prompt });
    expect(geminiDefault.body.contents[0].parts[1]).toEqual({
      inline_data: {
        mime_type: 'image/png',
        data: TINY_PNG_B64,
      },
    });

    const geminiProxy = buildGeminiVisionRequest(
      {
        provider: 'gemini',
        baseUrl: 'https://gemini-proxy.example.test/v1beta/',
        apiKey: MOCK_GEMINI_KEY,
        model: 'models/gemini-2.5-pro',
        concurrency: 2,
      },
      TINY_PNG_B64,
      'image/png',
      prompt,
    );
    expect(geminiProxy.url).toBe(
      'https://gemini-proxy.example.test/v1beta/models/gemini-2.5-pro:generateContent',
    );
    expect(geminiProxy.url).not.toContain(MOCK_GEMINI_KEY);
    expect(geminiProxy.headers['x-goog-api-key']).toBe(MOCK_GEMINI_KEY);
  });

  it('translates vision errors into plain Chinese, redacts secrets, and verifies testAiVisionConnection branches', async () => {
    // 1. Direct translateAiVisionError classifications
    const err401 = translateAiVisionError(null, 401, '{"error":{"message":"Incorrect API key"}}');
    expect(err401.errorKind).toBe('auth');
    expect(err401.retryable).toBe(false);

    const err403 = translateAiVisionError(null, 403, 'Forbidden');
    expect(err403.errorKind).toBe('auth');

    const err429 = translateAiVisionError(null, 429, '{"error":{"message":"Rate limit exceeded"}}');
    expect(err429.errorKind).toBe('rate_limit');
    expect(err429.retryable).toBe(true);

    const errModelUnsupported = translateAiVisionError(
      null,
      400,
      '{"error":{"message":"This model does not support image_url multimodal input"}}',
    );
    expect(errModelUnsupported.errorKind).toBe('model_unsupported');
    expect(errModelUnsupported.retryable).toBe(false);

    const errCors = translateAiVisionError(new TypeError('Failed to fetch'));
    expect(errCors.errorKind).toBe('cors');
    expect(errCors.message).toContain('CORS');

    const timeoutErr = new Error('The operation timed out');
    timeoutErr.name = 'TimeoutError';
    const errTimeout = translateAiVisionError(timeoutErr);
    expect(errTimeout.errorKind).toBe('network');
    expect(errTimeout.retryable).toBe(true);

    // 2. testAiVisionConnection: invalid_config
    const missingKeyRes = await testAiVisionConnection({
      provider: 'openai-compatible',
      baseUrl: MOCK_RELAY_BASE_URL,
      apiKey: '',
      model: 'gpt-4o',
      concurrency: 2,
    });
    expect(missingKeyRes.ok).toBe(false);
    expect(missingKeyRes.errorKind).toBe('invalid_config');
    expect(missingKeyRes.latencyMs).toBe(0);

    const badUrlRes = await testAiVisionConnection({
      provider: 'openai-compatible',
      baseUrl: 'ftp://not-http.example.test',
      apiKey: MOCK_OPENAI_KEY,
      model: 'gpt-4o',
      concurrency: 2,
    });
    expect(badUrlRes.ok).toBe(false);
    expect(badUrlRes.errorKind).toBe('invalid_config');

    const validConfig: AiVisionProviderConfig = {
      provider: 'openai-compatible',
      baseUrl: MOCK_RELAY_BASE_URL,
      apiKey: MOCK_OPENAI_KEY,
      model: 'gpt-4o',
      concurrency: 2,
    };

    // 3. 401 auth error (even if upstream body echoes key, returned message MUST redact key)
    const authRes = await testAiVisionConnection(validConfig, {
      fetchImpl: async () =>
        new Response(`Unauthorized for token ${MOCK_OPENAI_KEY}`, { status: 401 }),
    });
    expect(authRes.ok).toBe(false);
    expect(authRes.errorKind).toBe('auth');
    expect(authRes.message).not.toContain(MOCK_OPENAI_KEY);

    // 4. 400 fallback echoing key -> still strictly redacted
    const echoKeyRes = await testAiVisionConnection(validConfig, {
      fetchImpl: async () =>
        new Response(`Upstream error echoing Bearer ${MOCK_OPENAI_KEY} failed`, { status: 400 }),
    });
    expect(echoKeyRes.ok).toBe(false);
    expect(echoKeyRes.message).not.toContain(MOCK_OPENAI_KEY);

    // 5. 429 rate_limit
    const rateRes = await testAiVisionConnection(validConfig, {
      fetchImpl: async () => makeJsonResponse({ error: { message: 'Too many requests' } }, 429),
    });
    expect(rateRes.ok).toBe(false);
    expect(rateRes.errorKind).toBe('rate_limit');

    // 6. 400 model_unsupported
    const unsupportedRes = await testAiVisionConnection(validConfig, {
      fetchImpl: async () =>
        makeJsonResponse(
          { error: { message: 'Model deepseek-chat does not support image input' } },
          400,
        ),
    });
    expect(unsupportedRes.ok).toBe(false);
    expect(unsupportedRes.errorKind).toBe('model_unsupported');

    // 7. TypeError: Failed to fetch -> cors
    const corsRes = await testAiVisionConnection(validConfig, {
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    expect(corsRes.ok).toBe(false);
    expect(corsRes.errorKind).toBe('cors');

    // 8. Request timeout -> network
    const timedOutRes = await testAiVisionConnection(validConfig, {
      timeoutMs: 25,
      fetchImpl: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const abortErr = new Error('Aborted by timeout');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        }),
    });
    expect(timedOutRes.ok).toBe(false);
    expect(timedOutRes.errorKind).toBe('network');

    // 9. Successful vision probe (OpenAI & Gemini)
    const okOpenAi = await testAiVisionConnection(validConfig, {
      fetchImpl: async () => makeOpenAiOkResponse('OK'),
    });
    expect(okOpenAi.ok).toBe(true);
    expect(okOpenAi.latencyMs).toBeGreaterThanOrEqual(0);
    expect(okOpenAi.message).toContain('gpt-4o');

    const okGemini = await testAiVisionConnection(
      {
        provider: 'gemini',
        baseUrl: '',
        apiKey: MOCK_GEMINI_KEY,
        model: 'gemini-2.5-flash',
        concurrency: 2,
      },
      {
        fetchImpl: async (input, init) => {
          const urlStr = String(input);
          expect(urlStr).not.toContain(MOCK_GEMINI_KEY);
          const hdrs = init?.headers as Record<string, string>;
          expect(hdrs['x-goog-api-key']).toBe(MOCK_GEMINI_KEY);
          return makeGeminiOkResponse('OK');
        },
      },
    );
    expect(okGemini.ok).toBe(true);
  });

  it('extracts and deduplicates known place names from SillyTavern worldbooks, JSON arrays, and plain text while filtering system noise', () => {
    // 1. SillyTavern Worldbook object-map `{ entries: { "0": ... } }`
    const stWorldbookMap = JSON.stringify({
      entries: {
        '0': {
          uid: 0,
          comment: '[系统] 状态栏更新规则',
          key: ['状态栏', '系统'],
          content: '系统规则，不要输出为地名',
        },
        '1': {
          uid: 1,
          comment: '写作规则与文风提示词',
          key: ['规则', 'OOC'],
          content: '保持文风',
        },
        '1b': {
          uid: 10,
          comment: '系统：角色状态栏',
          key: ['状态栏'],
          content: '展示面板',
        },
        '2': {
          uid: 2,
          comment: '[地点] 铁关王城',
          key: ['铁关王城', '铁关堡', '/iron|castle/i'],
          secondary_keys: ['北境首府'],
          content: '北境最重要的王城要塞。',
        },
        '3': {
          uid: 3,
          comment: '翡翠港 / 暮光群岛',
          key: ['翡翠港', '这是一段非常长而且包含句号的普通背景描述句子。'],
          content: '南方贸易港。',
        },
      },
    });
    const mapRes = extractKnownPlacesFromWorldbookText(stWorldbookMap, 'worldbook.json');
    expect(mapRes.sourceFormat).toBe('sillytavern-worldbook');
    expect(mapRes.entryCount).toBe(5);
    expect(mapRes.places).toEqual(['铁关王城', '铁关堡', '北境首府', '翡翠港', '暮光群岛']);
    expect(mapRes.places.some((p) => p.includes('系统') || p.includes('规则') || p.includes('状态栏'))).toBe(
      false,
    );

    // 2. SillyTavern Worldbook array format `{ entries: [...] }`
    const stWorldbookArr = JSON.stringify({
      entries: [
        { comment: '[规则] 变量模板', key: ['MVU'] },
        { comment: '霜雪领', key: ['白狼关', '霜雪领'] },
        { comment: '银月帝国', keys: ['银月城'] },
      ],
    });
    const arrRes = extractKnownPlacesFromWorldbookText(stWorldbookArr, 'st_array.json');
    expect(arrRes.sourceFormat).toBe('sillytavern-worldbook');
    expect(arrRes.entryCount).toBe(3);
    expect(arrRes.places).toEqual(['霜雪领', '白狼关', '银月帝国', '银月城']);

    // 3. Plain JSON string array with duplicates & noise
    const jsonArr = JSON.stringify(['铁关王城', '翡翠港', '铁关王城', 'Ironhold', 'ironhold', '状态栏']);
    const jsonArrRes = extractKnownPlacesFromWorldbookText(jsonArr, 'places.json');
    expect(jsonArrRes.sourceFormat).toBe('json-array');
    expect(jsonArrRes.places).toEqual(['铁关王城', '翡翠港', 'Ironhold']);

    // 4. Plain text `.txt` with mixed delimiters, markdown bullets & duplicates
    const plainTxt = `
- 铁关王城
- 翡翠港、黑岩要塞
银月城, 白狼关; 铁关王城
[系统] 提示词
规则
    `;
    const txtRes = extractKnownPlacesFromWorldbookText(plainTxt, 'places.txt');
    expect(txtRes.sourceFormat).toBe('plain-text');
    expect(txtRes.places).toEqual(['铁关王城', '翡翠港', '黑岩要塞', '银月城', '白狼关']);
  });

  it('runs macro mode and hd-chunks mode (macro first, 1:1 lossless bounded concurrency <= config.concurrency, 429 backoff retry & streaming callbacks)', async () => {
    const worldBounds: BBox = [0, 0, 1600, 1000];
    const sourceImage = { width: 8000, height: 5000 } as unknown as CanvasImageSource;
    const config: AiVisionProviderConfig = {
      provider: 'openai-compatible',
      baseUrl: MOCK_RELAY_BASE_URL,
      apiKey: MOCK_OPENAI_KEY,
      model: 'gpt-4o',
      concurrency: 2,
    };

    // --- Part A: 'macro' single-step mode ---
    const macroRenderCalls: AiStepImageRenderRequest[] = [];
    const macroResults: AiAutoExtractionChunkResult[] = [];
    const macroProgress: AiAutoExtractionProgress[] = [];

    const macroSummary = await runAutoAiMapExtraction({
      config,
      mode: 'macro',
      sourceImage,
      sourceWidth: 8000,
      sourceHeight: 5000,
      worldBounds,
      knownPlaces: ['铁关王城', '翡翠港'],
      retryDelaysMs: [5, 10],
      imageRenderer: async (req) => {
        macroRenderCalls.push(req);
        return { dataUrl: `data:image/png;base64,${TINY_PNG_B64}`, base64: TINY_PNG_B64, mimeType: 'image/png' };
      },
      fetchImpl: async () =>
        makeOpenAiOkResponse(
          JSON.stringify({
            realms: [
              {
                name: '铁关王国',
                type: 'kingdom',
                polygon: [
                  [100, 100],
                  [600, 100],
                  [600, 500],
                  [100, 500],
                ],
              },
            ],
            settlements: [
              { name: '铁关王城', kind: 'capital', position: [300, 260], realmName: '铁关王国' },
            ],
            routes: [],
          }),
        ),
      onChunkResult: (res) => macroResults.push(res),
      onProgress: (p) => macroProgress.push(p),
    });

    expect(macroSummary.status).toBe('completed');
    expect(macroSummary.completedSteps).toBe(1);
    expect(macroSummary.totalSteps).toBe(1);
    expect(macroSummary.failedSteps).toBe(0);
    expect(macroSummary.discoveredRealms).toBe(1);
    expect(macroSummary.discoveredSettlements).toBe(1);
    expect(macroRenderCalls).toHaveLength(1);
    expect(macroRenderCalls[0].isMacro).toBe(true);
    expect(macroRenderCalls[0].maxOutputEdge).toBe(AI_MACRO_MAX_OUTPUT_EDGE);
    expect(macroResults).toHaveLength(1);
    expect(macroProgress[0].phase).toBe('preparing');
    expect(macroProgress[macroProgress.length - 1].phase).toBe('completed');

    // --- Part B: 'hd-chunks' mode (1 macro + 3x2 = 6 lossless 1:1 chunks => 7 total steps) ---
    const plannedChunks = planAiLosslessGridChunks(8000, 5000, worldBounds);
    expect(plannedChunks).toHaveLength(6);

    const renderLog: AiStepImageRenderRequest[] = [];
    const hdResults: AiAutoExtractionChunkResult[] = [];
    const hdProgress: AiAutoExtractionProgress[] = [];

    let macroCompletedBeforeChunks = false;
    let inFlight = 0;
    let peakConcurrency = 0;
    let chunkRetryInjected = false;
    let stepDispatchCounter = 0;

    const hdSummary = await runAutoAiMapExtraction({
      config,
      mode: 'hd-chunks',
      sourceImage,
      sourceWidth: 8000,
      sourceHeight: 5000,
      worldBounds,
      retryDelaysMs: [10, 20],
      imageRenderer: async (req) => {
        if (!req.isMacro) {
          // Macro step 0 MUST have already finished and fired onChunkResult before chunks start
          expect(macroCompletedBeforeChunks).toBe(true);
          // Strict 1:1 native lossless guarantee: maxOutputEdge must be undefined!
          expect(req.maxOutputEdge).toBeUndefined();
        } else {
          expect(req.maxOutputEdge).toBe(AI_MACRO_MAX_OUTPUT_EDGE);
        }
        renderLog.push(req);
        return `data:image/png;base64,${TINY_PNG_B64}`;
      },
      fetchImpl: async (_url, init) => {
        inFlight += 1;
        if (inFlight > peakConcurrency) {
          peakConcurrency = inFlight;
        }
        const callSeq = ++stepDispatchCounter;
        try {
          const parsedBody = JSON.parse(String(init?.body ?? '{}')) as {
            messages?: Array<{ content?: Array<{ text?: string }> }>;
          };
          const promptText = parsedBody.messages?.[0]?.content?.[0]?.text ?? '';
          const isMacroCall = promptText.includes('宏观总览');

          await delayMs(isMacroCall ? 5 : 18);

          // Inject a transient 429 rate-limit error on the first chunk request to verify automatic retry
          if (!isMacroCall && !chunkRetryInjected) {
            chunkRetryInjected = true;
            return makeJsonResponse({ error: { message: 'Rate limit exceeded' } }, 429);
          }

          if (isMacroCall) {
            return makeOpenAiOkResponse(
              JSON.stringify({
                realms: [
                  {
                    name: '铁关王国',
                    type: 'kingdom',
                    polygon: [
                      [80, 80],
                      [760, 80],
                      [760, 560],
                      [80, 560],
                    ],
                  },
                ],
                settlements: [
                  { name: '铁关王城', kind: 'capital', position: [320, 280], realmName: '铁关王国' },
                ],
                routes: [],
              }),
            );
          }

          // Return a distinct town per 1:1 chunk
          return makeOpenAiOkResponse(
            JSON.stringify({
              realms: [],
              settlements: [
                {
                  name: `分块城镇_${callSeq}`,
                  kind: 'town',
                  position: [120 + callSeq * 120, 200 + (callSeq % 3) * 180],
                  realmName: '铁关王国',
                },
              ],
              routes: [],
            }),
          );
        } finally {
          inFlight -= 1;
        }
      },
      onChunkResult: (res) => {
        if (res.isMacro) {
          macroCompletedBeforeChunks = true;
        }
        hdResults.push(res);
      },
      onProgress: (p) => hdProgress.push(p),
    });

    expect(hdSummary.status).toBe('completed');
    expect(hdSummary.totalSteps).toBe(7);
    expect(hdSummary.completedSteps).toBe(7);
    expect(hdSummary.failedSteps).toBe(0);
    expect(renderLog).toHaveLength(7);
    expect(hdResults).toHaveLength(7);
    expect(hdResults[0].isMacro).toBe(true);

    // Concurrency pool ran in parallel up to config.concurrency (2) and never exceeded it
    expect(peakConcurrency).toBeLessThanOrEqual(config.concurrency);
    expect(peakConcurrency).toBe(2);

    // Confirm 429 retry happened and was reported in onProgress
    expect(chunkRetryInjected).toBe(true);
    expect(hdProgress.some((p) => p.retriedChunks >= 1)).toBe(true);
    expect(hdProgress[hdProgress.length - 1].phase).toBe('completed');

    // --- Part C: Gemini provider + empty ocean chunk + partial_error resilience ---
    const geminiChunks: AiAutoExtractionChunkResult[] = [];
    let geminiStep = 0;
    const partialSummary = await runAutoAiMapExtraction({
      config: {
        provider: 'gemini',
        baseUrl: '',
        apiKey: MOCK_GEMINI_KEY,
        model: 'gemini-2.5-flash',
        concurrency: 2,
      },
      mode: 'hd-chunks',
      sourceImage: { width: 4200, height: 2200 } as unknown as CanvasImageSource,
      sourceWidth: 4200,
      sourceHeight: 2200,
      worldBounds,
      retryDelaysMs: [5, 10],
      imageRenderer: async () => `data:image/png;base64,${TINY_PNG_B64}`,
      fetchImpl: async (url, init) => {
        const urlStr = String(url);
        expect(urlStr).not.toContain(MOCK_GEMINI_KEY);
        const hdrs = init?.headers as Record<string, string>;
        expect(hdrs['x-goog-api-key']).toBe(MOCK_GEMINI_KEY);
        const idx = geminiStep++;
        if (idx === 0) {
          return makeGeminiOkResponse(
            JSON.stringify({
              realms: [],
              settlements: [{ name: '银月港', kind: 'port', position: [300, 300] }],
              routes: [],
            }),
          );
        }
        if (idx === 1) {
          // Valid empty ocean chunk should succeed without error
          return makeGeminiOkResponse(JSON.stringify({ realms: [], settlements: [], routes: [] }));
        }
        // Persistent 400 error on chunk 2 -> must NOT wipe out Step 0 & Chunk 1 results
        return makeJsonResponse(
          { error: { message: `Bad request with token ${MOCK_GEMINI_KEY}` } },
          400,
        );
      },
      onChunkResult: (res) => geminiChunks.push(res),
    });

    expect(partialSummary.status).toBe('partial_error');
    expect(partialSummary.completedSteps).toBe(2);
    expect(partialSummary.failedSteps).toBe(1);
    expect(geminiChunks).toHaveLength(2);
    expect(partialSummary.errors).toHaveLength(1);
    expect(partialSummary.errors[0]).not.toContain(MOCK_GEMINI_KEY);
  });

  it('aborts cleanly via AbortSignal mid-run, stops dispatching further chunks, and preserves already completed results', async () => {
    const worldBounds: BBox = [0, 0, 1600, 1000];
    const sourceImage = { width: 8000, height: 5000 } as unknown as CanvasImageSource;
    const controller = new AbortController();

    const completed: AiAutoExtractionChunkResult[] = [];
    let fetchDispatchCount = 0;

    const summary = await runAutoAiMapExtraction({
      config: {
        provider: 'openai-compatible',
        baseUrl: MOCK_RELAY_BASE_URL,
        apiKey: MOCK_OPENAI_KEY,
        model: 'gpt-4o',
        concurrency: 1, // Deterministic sequential chunk dispatch
      },
      mode: 'hd-chunks',
      sourceImage,
      sourceWidth: 8000,
      sourceHeight: 5000,
      worldBounds,
      signal: controller.signal,
      retryDelaysMs: [5, 10],
      imageRenderer: async () => `data:image/png;base64,${TINY_PNG_B64}`,
      fetchImpl: async () => {
        fetchDispatchCount += 1;
        await delayMs(5);
        return makeOpenAiOkResponse(
          JSON.stringify({
            realms: [],
            settlements: [
              {
                name: `保留城镇_${fetchDispatchCount}`,
                kind: 'town',
                position: [150 + fetchDispatchCount * 100, 300],
              },
            ],
            routes: [],
          }),
        );
      },
      onChunkResult: (res) => {
        completed.push(res);
        // Abort right after Step 0 (macro) + Chunk 1 finish
        if (completed.length === 2) {
          controller.abort();
        }
      },
    });

    expect(summary.status).toBe('aborted');
    expect(summary.totalSteps).toBe(7);
    expect(summary.completedSteps).toBe(2);
    expect(completed).toHaveLength(2);
    // Remaining 5 chunks must NEVER be dispatched after abort
    expect(fetchDispatchCount).toBe(2);
    expect(summary.discoveredSettlements).toBe(2);
  });

  it('streams incremental deduplicated merges, restores everything in 1 undo(), and guarantees ZERO API key leakage across all exports', async () => {
    const worldBounds: BBox = [0, 0, 1600, 1000];
    const initialDoc = createCleanAutoBackdropDoc('zero-leak-streaming-merge');
    const undoManager = createUndoManager(initialDoc, 50);

    let workingDoc = initialDoc;
    let workingScene = buildRenderScene(workingDoc);
    const collectedMutations: SingleWorldMutation[] = [];

    const secretConfig: AiVisionProviderConfig = {
      provider: 'openai-compatible',
      baseUrl: MOCK_RELAY_BASE_URL,
      apiKey: MOCK_OPENAI_KEY,
      model: 'gpt-4o',
      concurrency: 2,
    };

    // Save config into isolated mock storage (strictly separate from map document)
    const mockStorage = createMockStorage();
    saveAiVisionConfig(secretConfig, mockStorage);

    // 4000x2000 plans into 1 macro + 2 lossless chunks (R1C1, R1C2) = 3 total steps
    const stepPayloads = [
      // Step 0 (Macro): primary realm + capital + harbor
      {
        realms: [
          {
            name: '铁关王国',
            type: 'kingdom',
            polygon: [
              [100, 150],
              [650, 150],
              [650, 650],
              [100, 650],
            ],
          },
        ],
        settlements: [
          { name: '铁关王城', kind: 'capital', position: [320, 340], realmName: '铁关王国' },
          { name: '翡翠港', kind: 'port', position: [560, 480], realmName: '铁关王国' },
        ],
        routes: [
          { name: '王城大道', kind: 'road', fromName: '铁关王城', toName: '翡翠港' },
        ],
      },
      // Step 1 (Chunk 1): overlapping polygon for same realm + DUPLICATE 铁关王城 (same name) + new town
      {
        realms: [
          {
            name: '铁关王国',
            type: 'kingdom',
            polygon: [
              [500, 200],
              [900, 200],
              [900, 620],
              [500, 620],
            ],
          },
        ],
        settlements: [
          { name: '铁关王城', kind: 'capital', position: [322, 341], realmName: '铁关王国' },
          { name: '北境哨站', kind: 'fortress', position: [210, 210], realmName: '铁关王国' },
        ],
        routes: [
          // Duplicate route between same endpoints -> must be deduplicated
          { name: '王城大道', kind: 'road', fromName: '铁关王城', toName: '翡翠港' },
        ],
      },
      // Step 2 (Chunk 2): proximity-duplicate 翡翠港 (within 10 units) + new town + route
      {
        realms: [],
        settlements: [
          { name: '翡翠旧港', kind: 'port', position: [564, 482], realmName: '铁关王国' },
          { name: '东岭矿镇', kind: 'town', position: [820, 420], realmName: '铁关王国' },
        ],
        routes: [
          { name: '东岭商道', kind: 'road', fromName: '翡翠港', toName: '东岭矿镇' },
        ],
      },
    ];

    let reqIndex = 0;
    const summary = await runAutoAiMapExtraction({
      config: secretConfig,
      mode: 'hd-chunks',
      sourceImage: { width: 4200, height: 2200 } as unknown as CanvasImageSource,
      sourceWidth: 4200,
      sourceHeight: 2200,
      worldBounds,
      retryDelaysMs: [5, 10],
      imageRenderer: async () => `data:image/png;base64,${TINY_PNG_B64}`,
      fetchImpl: async () => {
        const payload = stepPayloads[Math.min(reqIndex, stepPayloads.length - 1)];
        reqIndex += 1;
        return makeOpenAiOkResponse(JSON.stringify(payload));
      },
      onChunkResult: (result) => {
        const plan = planAiExtractMergeMutations(workingDoc, workingScene, result.payload);
        if (plan.mutation.mutations.length > 0) {
          const applied = applyMutation(workingDoc, plan.mutation, {
            actor: 'user',
            summary: `AI 识图块「${result.chunkLabel}」`,
            recordLog: false,
          });
          workingDoc = applied.document;
          workingScene = applied.scene;
          collectedMutations.push(...plan.mutation.mutations);
        }
      },
    });

    expect(summary.status).toBe('completed');
    expect(summary.completedSteps).toBe(3);

    // Mirror useMapStudio.ts single unified eventLog & single undo checkpoint commit
    const finalDoc: MapDocumentV1 = structuredClone(workingDoc);
    finalDoc.timeline.eventLog.push({
      id: 'evt_ai_auto_test',
      timestamp: '2026-01-01T00:00:00.000Z',
      snapshotId: finalDoc.timeline.activeSnapshotId,
      actor: 'user',
      summary: 'AI 全自动识图（高清全细节）：新增 1 个势力、新增 4 座城镇、新增 2 条路线',
      mutation: {
        type: 'world:batch',
        mutations: collectedMutations.slice(0, 200),
        summary: 'AI 全自动识图合并',
      },
    });
    undoManager.push(finalDoc);

    // 1. Streaming deduplication & polygon fusion checks
    expect(validateDocument(finalDoc).ok).toBe(true);
    expect(finalDoc.layers.realms).toHaveLength(1);
    const mergedScene = buildRenderScene(finalDoc);
    const mergedRealm = mergedScene.realms.find((r) => r.name === '铁关王国')!;
    expect(mergedRealm.polygons).toHaveLength(1); // Overlapping macro + chunk1 fused cleanly!

    // Deduplicated settlements: 铁关王城, 翡翠港 (proximity-deduped 翡翠旧港), 北境哨站, 东岭矿镇
    expect(finalDoc.layers.settlements).toHaveLength(4);
    expect(finalDoc.layers.settlements.map((s) => s.name)).toEqual([
      '铁关王城',
      '翡翠港',
      '北境哨站',
      '东岭矿镇',
    ]);
    // Deduplicated routes: 王城大道 + 东岭商道
    expect(finalDoc.layers.routes).toHaveLength(2);

    // 2. Zero API key / Base URL leakage across MapDocumentV1, BaseMapDocument, .worldmap.zip, eventLog
    const docJson = serializeDocument(finalDoc);
    const eventLogJson = JSON.stringify(finalDoc.timeline.eventLog);
    const baseMap = mapDocumentToBaseMap(finalDoc);
    expect(validateBaseMapDocument(baseMap).ok).toBe(true);
    const baseMapJson = JSON.stringify(baseMap);

    const manifest = createAtlasManifest(finalDoc);
    const zipBlob = await packWorldMapZip({
      manifest,
      nodes: { [manifest.rootNodeId]: finalDoc },
      assets: new Map(),
    });
    const zipBytes = new Uint8Array(await zipBlob.arrayBuffer());
    const zipLatin1 = Array.from(zipBytes, (b) => String.fromCharCode(b)).join('');
    const unpacked = await unpackWorldMapZip(zipBlob);
    const unpackedJson = JSON.stringify({
      manifest: unpacked.manifest,
      nodes: unpacked.nodes,
    });

    for (const serializedArtifact of [docJson, eventLogJson, baseMapJson, zipLatin1, unpackedJson]) {
      expect(serializedArtifact).not.toContain(MOCK_OPENAI_KEY);
      expect(serializedArtifact).not.toContain(MOCK_RELAY_BASE_URL);
      expect(serializedArtifact).not.toContain(AI_VISION_STORAGE_KEY);
    }

    // 3. Single-step undo() reverts the entire multi-chunk auto-extraction atomically
    expect(undoManager.canUndo()).toBe(true);
    const revertedDoc = undoManager.undo();
    expect(revertedDoc).not.toBeNull();
    expect(revertedDoc!.layers.realms).toHaveLength(0);
    expect(revertedDoc!.layers.settlements).toHaveLength(0);
    expect(revertedDoc!.layers.routes).toHaveLength(0);
    expect(undoManager.canUndo()).toBe(false);
  });

  it('fetches, deduplicates, and sorts models from OpenAI-compatible /models (both data[] and relay models[])', async () => {
    const req1 = buildAiVisionModelsRequest({
      provider: 'openai-compatible',
      baseUrl: `${MOCK_RELAY_BASE_URL}/chat/completions/`,
      apiKey: MOCK_OPENAI_KEY,
      model: '',
      concurrency: 2,
    });
    expect(req1.method).toBe('GET');
    expect(req1.url).toBe(`${MOCK_RELAY_BASE_URL}/models`);
    expect(req1.headers.Authorization).toBe(`Bearer ${MOCK_OPENAI_KEY}`);

    // Standard OpenAI { data: [...] } response with duplicates & unsorted IDs
    const seenUrls: string[] = [];
    const seenAuths: string[] = [];
    const openAiRes = await fetchAiVisionModels(
      {
        provider: 'openai-compatible',
        baseUrl: `${MOCK_RELAY_BASE_URL}/`,
        apiKey: MOCK_OPENAI_KEY,
        model: '',
        concurrency: 2,
      },
      {
        fetchImpl: async (url, init) => {
          seenUrls.push(String(url));
          seenAuths.push((init?.headers as Record<string, string>)?.Authorization ?? '');
          return makeJsonResponse({
            object: 'list',
            data: [
              { id: 'gpt-4o-mini' },
              { id: 'claude-sonnet-4-5' },
              { id: 'gpt-4o-mini' }, // duplicate
              { id: 'gemini-2.5-pro' },
            ],
          });
        },
      },
    );

    expect(openAiRes.ok).toBe(true);
    expect(seenUrls[0]).toBe(`${MOCK_RELAY_BASE_URL}/models`);
    expect(seenAuths[0]).toBe(`Bearer ${MOCK_OPENAI_KEY}`);
    expect(openAiRes.models.map((m) => m.id)).toEqual([
      'claude-sonnet-4-5',
      'gemini-2.5-pro',
      'gpt-4o-mini',
    ]);
    expect(openAiRes.message).toContain('3');

    // Relay variant returning { models: [...] } with mixed string & object items
    const relayRes = await fetchAiVisionModels(
      {
        provider: 'openai-compatible',
        baseUrl: MOCK_RELAY_BASE_URL,
        apiKey: MOCK_OPENAI_KEY,
        model: '',
        concurrency: 2,
      },
      {
        fetchImpl: async () =>
          makeJsonResponse({
            models: [
              'qwen-vl-max',
              { id: 'deepseek-vl2', displayName: 'DeepSeek VL2' },
              'qwen-vl-max',
            ],
          }),
      },
    );
    expect(relayRes.ok).toBe(true);
    expect(relayRes.models).toEqual([
      { id: 'deepseek-vl2', displayName: 'DeepSeek VL2' },
      { id: 'qwen-vl-max' },
    ]);
  });

  it('fetches Gemini native /models via x-goog-api-key header only, strips models/ prefix, and filters for generateContent', async () => {
    const customProxy = 'https://gemini-proxy.example.test/v1beta/';
    const seenUrls: string[] = [];
    const seenHeaders: Record<string, string>[] = [];

    const geminiRes = await fetchAiVisionModels(
      {
        provider: 'gemini',
        baseUrl: customProxy,
        apiKey: MOCK_GEMINI_KEY,
        model: '',
        concurrency: 2,
      },
      {
        fetchImpl: async (url, init) => {
          seenUrls.push(String(url));
          seenHeaders.push((init?.headers as Record<string, string>) ?? {});
          return makeJsonResponse({
            models: [
              {
                name: 'models/text-embedding-004',
                displayName: 'Text Embedding 004',
                supportedGenerationMethods: ['embedContent'],
              },
              {
                name: 'models/gemini-2.5-pro',
                displayName: 'Gemini 2.5 Pro',
                supportedGenerationMethods: ['generateContent', 'countTokens'],
              },
              {
                name: 'models/gemini-2.5-flash',
                displayName: 'Gemini 2.5 Flash',
                supportedGenerationMethods: ['generateContent'],
              },
              {
                name: 'models/gemini-2.5-flash',
                displayName: 'Gemini 2.5 Flash',
                supportedGenerationMethods: ['generateContent'],
              },
            ],
          });
        },
      },
    );

    expect(geminiRes.ok).toBe(true);
    expect(seenUrls[0]).toBe('https://gemini-proxy.example.test/v1beta/models');
    expect(seenUrls[0]).not.toContain(MOCK_GEMINI_KEY);
    expect(seenUrls[0]).not.toContain('key=');
    expect(seenHeaders[0]['x-goog-api-key']).toBe(MOCK_GEMINI_KEY);
    // Embedding-only model dropped, models/ prefix stripped, deduplicated & sorted
    expect(geminiRes.models).toEqual([
      { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' },
      { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' },
    ]);

    // Default Google Gemini endpoint when baseUrl is empty
    const defaultReq = buildAiVisionModelsRequest({
      provider: 'gemini',
      baseUrl: '',
      apiKey: MOCK_GEMINI_KEY,
      model: '',
      concurrency: 2,
    });
    expect(defaultReq.url).toBe(`${DEFAULT_GEMINI_BASE_URL}/models`);
    expect(defaultReq.url).not.toContain(MOCK_GEMINI_KEY);
    expect(defaultReq.headers['x-goog-api-key']).toBe(MOCK_GEMINI_KEY);
  });

  it('returns plain-Chinese non-blocking errors for /models failures and isolates saved API profiles in localStorage', async () => {
    // Missing key -> invalid_config
    const noKey = await fetchAiVisionModels({
      provider: 'openai-compatible',
      baseUrl: MOCK_RELAY_BASE_URL,
      apiKey: '',
      model: '',
      concurrency: 2,
    });
    expect(noKey.ok).toBe(false);
    expect(noKey.errorKind).toBe('invalid_config');

    // Relay without /models endpoint (HTTP 404)
    const noEndpoint = await fetchAiVisionModels(
      {
        provider: 'openai-compatible',
        baseUrl: MOCK_RELAY_BASE_URL,
        apiKey: MOCK_OPENAI_KEY,
        model: '',
        concurrency: 2,
      },
      { fetchImpl: async () => makeJsonResponse({ error: 'Not Found' }, 404) },
    );
    expect(noEndpoint.ok).toBe(false);
    expect(noEndpoint.message).toContain('/models');
    expect(noEndpoint.message).toContain('手动');

    // HTTP 401 auth error must redact key
    const authFail = await fetchAiVisionModels(
      {
        provider: 'openai-compatible',
        baseUrl: MOCK_RELAY_BASE_URL,
        apiKey: MOCK_OPENAI_KEY,
        model: '',
        concurrency: 2,
      },
      {
        fetchImpl: async () =>
          makeJsonResponse({ error: { message: `Invalid key ${MOCK_OPENAI_KEY}` } }, 401),
      },
    );
    expect(authFail.ok).toBe(false);
    expect(authFail.errorKind).toBe('auth');
    expect(authFail.message).not.toContain(MOCK_OPENAI_KEY);
    expect(authFail.message).toContain('手动');

    // Browser CORS error
    const corsFail = await fetchAiVisionModels(
      {
        provider: 'openai-compatible',
        baseUrl: MOCK_RELAY_BASE_URL,
        apiKey: MOCK_OPENAI_KEY,
        model: '',
        concurrency: 2,
      },
      {
        fetchImpl: async () => {
          throw new TypeError('Failed to fetch');
        },
      },
    );
    expect(corsFail.ok).toBe(false);
    expect(corsFail.errorKind).toBe('cors');
    expect(corsFail.message).toContain('CORS');

    // Isolated multi-profile localStorage CRUD
    const mockStorage = createMockStorage();
    expect(loadSavedAiVisionProfiles(mockStorage)).toEqual([]);

    const afterFirst = saveAiVisionProfile(
      {
        name: '自用中转站',
        config: {
          provider: 'openai-compatible',
          baseUrl: MOCK_RELAY_BASE_URL,
          apiKey: MOCK_OPENAI_KEY,
          model: 'claude-sonnet-4-5',
          concurrency: 3,
        },
      },
      mockStorage,
    );
    expect(afterFirst).toHaveLength(1);
    expect(mockStorage.getItem(AI_VISION_PROFILES_STORAGE_KEY)).toBeTruthy();

    const afterSecond = saveAiVisionProfile(
      {
        name: 'Gemini 官方',
        config: {
          provider: 'gemini',
          baseUrl: DEFAULT_GEMINI_BASE_URL,
          apiKey: MOCK_GEMINI_KEY,
          model: 'gemini-2.5-flash',
          concurrency: 2,
        },
      },
      mockStorage,
    );
    expect(afterSecond).toHaveLength(2);
    expect(afterSecond[0].name).toBe('Gemini 官方');

    // Updating existing profile name replaces instead of duplicating
    const afterUpdate = saveAiVisionProfile(
      {
        name: '自用中转站',
        config: {
          provider: 'openai-compatible',
          baseUrl: MOCK_RELAY_BASE_URL,
          apiKey: MOCK_OPENAI_KEY,
          model: 'gemini-2.5-pro',
          concurrency: 2,
        },
      },
      mockStorage,
    );
    expect(afterUpdate).toHaveLength(2);
    expect(afterUpdate[0].config.model).toBe('gemini-2.5-pro');

    const afterDelete = deleteSavedAiVisionProfile(afterUpdate[0].id, mockStorage);
    expect(afterDelete).toHaveLength(1);
    expect(afterDelete[0].name).toBe('Gemini 官方');

    expect(clearAllSavedAiVisionProfiles(mockStorage)).toBe(true);
    expect(loadSavedAiVisionProfiles(mockStorage)).toEqual([]);
  });
});
