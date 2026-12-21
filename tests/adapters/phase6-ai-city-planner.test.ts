/**
 * World Map Studio — Phase 6 Pure-Text AI City Blueprint Planner Regression Tests
 *
 * 100% offline deterministic Node / Vitest tests — zero real network or browser DOM.
 * Verifies:
 *  1. `buildOpenAiTextRequest` & `buildGeminiTextRequest` (Gemini API key strictly via
 *     `x-goog-api-key` header, NEVER in URL query string).
 *  2. `planCityBlueprintWithAi` offline with mocked `fetchImpl`:
 *     - OpenAI-compatible JSON parsing + normalization + prototype-pollution defense;
 *     - Gemini native parsing stripping `<think>...</think>` and Markdown ```json fences;
 *     - Error classification (`invalid_config`, `401 -> auth`, `429 -> rate_limit`,
 *       `TypeError: Failed to fetch -> cors`) with redacted plain-Chinese messages.
 *  3. Zero-leak API key guarantee across `PlanCityBlueprintWithAiResult`, `CityBlueprintSpec`,
 *     generated `MapDocumentV1`, `doc.extensions['wms.cityBlueprint']`, and `mapDocumentToBaseMap`.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GEMINI_BASE_URL,
  buildGeminiTextRequest,
  buildOpenAiTextRequest,
  planCityBlueprintWithAi,
  type AiVisionProviderConfig,
} from '../../src/adapters';
import { mapDocumentToBaseMap, validateBaseMapDocument } from '../../src/bridge';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  buildRenderScene,
  generateSettlementStreetMap,
} from '../../src/engine';
import { serializeDocument, validateDocument } from '../../src/schema';

/* -------------------------------------------------------------------------- */
/* Offline Test Constants & Helpers (Hygiene-Safe Mock Tokens Only)           */
/* -------------------------------------------------------------------------- */

const MOCK_CITY_PLANNER_KEY = 'mock-city-planner-token-001';
const MOCK_GEMINI_PLANNER_KEY = 'mock-city-planner-gemini-002';
const MOCK_OPENAI_BASE_URL = 'https://mock-city-planner.example.test/v1';
const MOCK_GEMINI_PROXY_URL = 'https://mock-gemini-proxy.example.test/v1beta';

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeOpenAiTextOkResponse(content: string): Response {
  return makeJsonResponse({
    id: 'chatcmpl-p6-mock',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content,
        },
      },
    ],
  });
}

function makeGeminiTextOkResponse(parts: Array<{ text: string; thought?: boolean }>): Response {
  return makeJsonResponse({
    candidates: [
      {
        content: {
          role: 'model',
          parts,
        },
        finishReason: 'STOP',
      },
    ],
  });
}

/* -------------------------------------------------------------------------- */
/* 1. Request Builders (OpenAI-Compatible & Google Gemini Native)             */
/* -------------------------------------------------------------------------- */

describe('Phase 6 ①: buildOpenAiTextRequest & buildGeminiTextRequest', () => {
  it('builds OpenAI-compatible pure-text requests normalizing /chat/completions and Bearer auth', () => {
    const configBase: AiVisionProviderConfig = {
      provider: 'openai-compatible',
      baseUrl: `${MOCK_OPENAI_BASE_URL}///`,
      apiKey: `  ${MOCK_CITY_PLANNER_KEY}  `,
      model: '  gpt-4o-mini  ',
      concurrency: 2,
    };

    const req = buildOpenAiTextRequest(configBase, '系统提示词', '规划三层奇幻王都');
    expect(req.url).toBe(`${MOCK_OPENAI_BASE_URL}/chat/completions`);
    expect(req.method).toBe('POST');
    expect(req.headers['Content-Type']).toBe('application/json');
    expect(req.headers.Authorization).toBe(`Bearer ${MOCK_CITY_PLANNER_KEY}`);
    expect(req.body.model).toBe('gpt-4o-mini');
    expect(req.body.temperature).toBe(0.3);
    expect(req.body.messages).toEqual([
      { role: 'system', content: '系统提示词' },
      { role: 'user', content: '规划三层奇幻王都' },
    ]);

    // Does not duplicate /chat/completions when already supplied
    const reqFull = buildOpenAiTextRequest(
      { ...configBase, baseUrl: `${MOCK_OPENAI_BASE_URL}/chat/completions` },
      '',
      '仅用户提示词',
    );
    expect(reqFull.url).toBe(`${MOCK_OPENAI_BASE_URL}/chat/completions`);
    expect(reqFull.body.messages).toEqual([{ role: 'user', content: '仅用户提示词' }]);
  });

  it('builds Gemini native pure-text requests sending API key strictly in x-goog-api-key header and NEVER in URL query', () => {
    // Official default baseUrl
    const reqDefault = buildGeminiTextRequest(
      {
        provider: 'gemini',
        baseUrl: '',
        apiKey: MOCK_GEMINI_PLANNER_KEY,
        model: 'gemini-2.5-flash',
        concurrency: 2,
      },
      '系统规划规则',
      '帮我设计一座双层蒸汽都市',
    );

    expect(reqDefault.method).toBe('POST');
    expect(reqDefault.url).toBe(
      `${DEFAULT_GEMINI_BASE_URL}/models/gemini-2.5-flash:generateContent`,
    );
    expect(reqDefault.headers['x-goog-api-key']).toBe(MOCK_GEMINI_PLANNER_KEY);
    expect(reqDefault.headers.Authorization).toBeUndefined();
    expect(reqDefault.url).not.toContain(MOCK_GEMINI_PLANNER_KEY);
    expect(new URL(reqDefault.url).searchParams.has('key')).toBe(false);
    expect(new URL(reqDefault.url).searchParams.has('api_key')).toBe(false);
    expect(reqDefault.body.generationConfig).toEqual({ temperature: 0.3 });
    expect(reqDefault.body.systemInstruction).toEqual({
      parts: [{ text: '系统规划规则' }],
    });

    // Even if a user accidentally pastes `?key=...&api_key=...` into baseUrl, buildGeminiTextRequest strips it!
    const reqWithAccidentalQuery = buildGeminiTextRequest(
      {
        provider: 'gemini',
        baseUrl: `${MOCK_GEMINI_PROXY_URL}?key=${MOCK_GEMINI_PLANNER_KEY}&api_key=leaked-query-param`,
        apiKey: MOCK_GEMINI_PLANNER_KEY,
        model: 'gemini-2.5-pro',
        concurrency: 2,
      },
      '系统规则',
      '用户描述',
    );
    const parsedUrl = new URL(reqWithAccidentalQuery.url);
    expect(reqWithAccidentalQuery.headers['x-goog-api-key']).toBe(MOCK_GEMINI_PLANNER_KEY);
    expect(parsedUrl.searchParams.has('key')).toBe(false);
    expect(parsedUrl.searchParams.has('api_key')).toBe(false);
    expect(reqWithAccidentalQuery.url).not.toContain(MOCK_GEMINI_PLANNER_KEY);
    expect(reqWithAccidentalQuery.url).not.toContain('leaked-query-param');
  });
});

/* -------------------------------------------------------------------------- */
/* 2. planCityBlueprintWithAi (OpenAI, Gemini <think>+Fence, Errors & Safety) */
/* -------------------------------------------------------------------------- */

describe('Phase 6 ②: planCityBlueprintWithAi (OpenAI/Gemini parsing, error translation & zero-leak key)', () => {
  it('parses and normalizes OpenAI-compatible multi-tier JSON while stripping prototype-pollution keys', async () => {
    const config: AiVisionProviderConfig = {
      provider: 'openai-compatible',
      baseUrl: MOCK_OPENAI_BASE_URL,
      apiKey: MOCK_CITY_PLANNER_KEY,
      model: 'gpt-4o',
      concurrency: 2,
    };

    let capturedUrl = '';
    let capturedAuthHeader = '';

    const rawAiJson = JSON.stringify({
      __proto__: { pollutedFromAi: true },
      title: '星辉王都',
      settlementKind: 'capital',
      stackMode: 'tiered_citadel',
      tiers: [
        { id: 'floor-1f', zIndex: 0, label: '1F 外城平民层', shortCode: '1F', role: 'outer', radiusRatio: 1.0 },
        { id: 'floor-2f', zIndex: 1, label: '2F 商业与公会层', shortCode: '2F', role: 'commercial', radiusRatio: 0.72 },
        { id: 'floor-3f', zIndex: 2, label: '3F 星辉王宫层', shortCode: '3F', role: 'citadel', radiusRatio: 0.48 },
      ],
      landmarks: [
        { id: 'lm_1', name: '冒险者公会', category: 'adventurer_guild', tierId: 'floor-1f', size: 'large', summary: '悬赏墙贴满龙巢委托的热闹大厅。' },
        { id: 'lm_2', name: '炼金术师公会', category: 'alchemy_guild', tierId: 'floor-2f', size: 'large', summary: '翠绿玻璃穹顶下的魔药蒸馏塔。' },
        { id: 'lm_3', name: '星辉王宫', category: 'palace', tierId: 'floor-3f', size: 'monumental', summary: '俯瞰全城的白石议政殿。' },
        { id: 'lm_4', name: '星象秘苑', category: 'unknown_ai_cat', tierId: '3F', size: 'medium', summary: '贵族密谈的星盘庭院。' },
      ],
      namedStreets: [
        { id: 'st_1', name: '老酒馆街', tierId: 'floor-1f', kind: 'street' },
        { id: 'st_2', name: '白银商业大道', tierId: 'floor-2f', kind: 'arterial' },
      ],
    });

    const result = await planCityBlueprintWithAi({
      config,
      promptText: '王都分三层，底层有冒险者公会和老酒馆街，中层有白银商业大道和炼金术师公会，顶层有星辉王宫。',
      context: {
        cityName: '星辉王都',
        settlementKind: 'capital',
        preferredStackMode: 'tiered_citadel',
        existingAnchorsSummary: ['北门大道', '东门大道'],
      },
      fetchImpl: async (url, init) => {
        capturedUrl = String(url);
        const headers = init?.headers as Record<string, string> | undefined;
        capturedAuthHeader = headers?.Authorization ?? '';
        return makeOpenAiTextOkResponse(rawAiJson);
      },
    });

    expect(result.ok).toBe(true);
    expect(capturedUrl).toBe(`${MOCK_OPENAI_BASE_URL}/chat/completions`);
    expect(capturedAuthHeader).toBe(`Bearer ${MOCK_CITY_PLANNER_KEY}`);
    expect(({} as Record<string, unknown>).pollutedFromAi).toBeUndefined();

    expect(result.blueprint).toBeDefined();
    expect(result.blueprint!.stackMode).toBe('tiered_citadel');
    expect(result.blueprint!.tiers).toHaveLength(3);
    expect(result.blueprint!.landmarks).toHaveLength(4);
    // Unknown category safely normalized to 'custom' & shortCode '3F' resolved to 'floor-3f'
    const normalizedCustom = result.blueprint!.landmarks.find((l) => l.name === '星象秘苑')!;
    expect(normalizedCustom.category).toBe('custom');
    expect(normalizedCustom.tierId).toBe('floor-3f');
    expect(result.blueprint!.namedStreets.map((s) => s.name)).toEqual([
      '老酒馆街',
      '白银商业大道',
    ]);
  });

  it('parses Gemini native response wrapped with <think>...</think> and Markdown JSON fence via x-goog-api-key header only', async () => {
    const config: AiVisionProviderConfig = {
      provider: 'gemini',
      baseUrl: '',
      apiKey: MOCK_GEMINI_PLANNER_KEY,
      model: 'gemini-2.5-flash',
      concurrency: 2,
    };

    let capturedUrl = '';
    let capturedGeminiHeader = '';

    const fencedGeminiPayload = [
      '<think>',
      '先分析用户想要上下双层蒸汽都市并附带地下暗渠层...',
      '{ "not_final_draft": true }',
      '</think>',
      '以下为整理后的城池蓝图：',
      '```json',
      JSON.stringify(
        {
          title: '双穹齿轮城',
          settlementKind: 'city',
          stackMode: 'stacked_decks',
          tiers: [
            { id: 'floor-b1', zIndex: -1, label: 'B1 地下暗渠层', shortCode: 'B1', role: 'underworld' },
            { id: 'floor-1f', zIndex: 0, label: '1F 下城工坊甲板', shortCode: '1F', role: 'deck', radiusRatio: 0.96 },
            { id: 'floor-2f', zIndex: 1, label: '2F 上城议会甲板', shortCode: '2F', role: 'deck', radiusRatio: 0.96 },
          ],
          landmarks: [
            { id: 'g_1', name: '暗渠黑市', category: 'black_market', tierId: 'floor-b1', summary: '废热蒸汽管道下的秘密交易所。' },
            { id: 'g_2', name: '齿轮工坊', category: 'smith', tierId: 'floor-1f', summary: '昼夜轰鸣的精密蒸汽锻坊。' },
            { id: 'g_3', name: '大议会厅', category: 'palace', tierId: 'floor-2f', summary: '黄铜穹顶下的最高议政中枢。' },
          ],
          namedStreets: [
            { id: 'gs_1', name: '蒸汽管道长街', tierId: 'floor-1f', kind: 'arterial' },
            { id: 'gs_2', name: '天穹大道', tierId: 'floor-2f', kind: 'arterial' },
          ],
        },
        null,
        2,
      ),
      '```',
    ].join('\n');

    const result = await planCityBlueprintWithAi({
      config,
      promptText: '上下双层蒸汽都市加上地下暗渠黑市。',
      fetchImpl: async (url, init) => {
        capturedUrl = String(url);
        const headers = init?.headers as Record<string, string> | undefined;
        capturedGeminiHeader = headers?.['x-goog-api-key'] ?? '';
        return makeGeminiTextOkResponse([
          { text: 'internal thought chain should be ignored', thought: true },
          { text: fencedGeminiPayload },
        ]);
      },
    });

    expect(result.ok).toBe(true);
    expect(capturedGeminiHeader).toBe(MOCK_GEMINI_PLANNER_KEY);
    expect(capturedUrl).not.toContain(MOCK_GEMINI_PLANNER_KEY);
    expect(new URL(capturedUrl).searchParams.has('key')).toBe(false);

    expect(result.blueprint).toBeDefined();
    expect(result.blueprint!.stackMode).toBe('stacked_decks');
    expect(result.blueprint!.tiers.map((t) => t.shortCode)).toEqual(['B1', '1F', '2F']);
    expect(result.blueprint!.landmarks.find((l) => l.name === '暗渠黑市')?.tierId).toBe('floor-b1');
    expect(result.blueprint!.landmarks.find((l) => l.name === '大议会厅')?.tierId).toBe('floor-2f');
    expect(result.blueprint!.namedStreets).toHaveLength(2);
  });

  it('classifies invalid_config, 401 -> auth, 429 -> rate_limit, and Failed to fetch -> cors into redacted Chinese plain-language messages', async () => {
    const validConfig: AiVisionProviderConfig = {
      provider: 'openai-compatible',
      baseUrl: MOCK_OPENAI_BASE_URL,
      apiKey: MOCK_CITY_PLANNER_KEY,
      model: 'gpt-4o',
      concurrency: 2,
    };

    // 1. invalid_config (missing API Key / empty prompt) — never invokes fetch
    let fetchCalls = 0;
    const missingKeyRes = await planCityBlueprintWithAi({
      config: { ...validConfig, apiKey: '   ' },
      promptText: '一座海港城',
      fetchImpl: async () => {
        fetchCalls += 1;
        return makeOpenAiTextOkResponse('{}');
      },
    });
    expect(missingKeyRes.ok).toBe(false);
    expect(missingKeyRes.errorKind).toBe('invalid_config');
    expect(missingKeyRes.message).toContain('API Key');
    expect(fetchCalls).toBe(0);

    const emptyPromptRes = await planCityBlueprintWithAi({
      config: validConfig,
      promptText: '   ',
      fetchImpl: async () => {
        fetchCalls += 1;
        return makeOpenAiTextOkResponse('{}');
      },
    });
    expect(emptyPromptRes.ok).toBe(false);
    expect(emptyPromptRes.errorKind).toBe('invalid_config');
    expect(fetchCalls).toBe(0);

    // 2. HTTP 401 -> auth (redacting any echoed key)
    const authRes = await planCityBlueprintWithAi({
      config: validConfig,
      promptText: '三层奇幻王都',
      fetchImpl: async () =>
        makeJsonResponse(
          { error: { message: `Invalid API key: ${MOCK_CITY_PLANNER_KEY}` } },
          401,
        ),
    });
    expect(authRes.ok).toBe(false);
    expect(authRes.errorKind).toBe('auth');
    expect(authRes.message).toContain('API Key');
    expect(authRes.message).not.toContain(MOCK_CITY_PLANNER_KEY);

    // 3. HTTP 429 -> rate_limit
    const rateLimitRes = await planCityBlueprintWithAi({
      config: validConfig,
      promptText: '三层奇幻王都',
      fetchImpl: async () =>
        makeJsonResponse({ error: { message: 'Rate limit exceeded' } }, 429),
    });
    expect(rateLimitRes.ok).toBe(false);
    expect(rateLimitRes.errorKind).toBe('rate_limit');
    expect(rateLimitRes.message).toMatch(/限流|余额/);
    expect(rateLimitRes.message).not.toContain(MOCK_CITY_PLANNER_KEY);

    // 4. TypeError: Failed to fetch -> cors
    const corsRes = await planCityBlueprintWithAi({
      config: validConfig,
      promptText: '三层奇幻王都',
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    expect(corsRes.ok).toBe(false);
    expect(corsRes.errorKind).toBe('cors');
    expect(corsRes.message).toMatch(/跨域|CORS/);
    expect(corsRes.message).not.toContain(MOCK_CITY_PLANNER_KEY);

    // 5. Fallback error echoing key directly in body still redacts key completely
    const unknownEchoRes = await planCityBlueprintWithAi({
      config: validConfig,
      promptText: '三层奇幻王都',
      fetchImpl: async () =>
        makeJsonResponse(
          { error: { message: `Gateway rejected credential ${MOCK_CITY_PLANNER_KEY}` } },
          418,
        ),
    });
    expect(unknownEchoRes.ok).toBe(false);
    expect(unknownEchoRes.message).not.toContain(MOCK_CITY_PLANNER_KEY);
  });

  it('guarantees ZERO API key leakage across returned CityBlueprintSpec, MapDocumentV1, wms.cityBlueprint extension, and mapDocumentToBaseMap', async () => {
    const config: AiVisionProviderConfig = {
      provider: 'openai-compatible',
      baseUrl: MOCK_OPENAI_BASE_URL,
      apiKey: MOCK_CITY_PLANNER_KEY,
      model: 'gpt-4o',
      concurrency: 2,
    };

    const aiRes = await planCityBlueprintWithAi({
      config,
      promptText: '王都分三层：底层有冒险者公会和老酒馆街；中层有白银商业大道和炼金术师公会；顶层有星辉王宫。',
      context: { cityName: '零泄露王都', settlementKind: 'capital' },
      fetchImpl: async () =>
        makeOpenAiTextOkResponse(
          JSON.stringify({
            title: '零泄露王都',
            settlementKind: 'capital',
            stackMode: 'tiered_citadel',
            tiers: [
              { id: 'floor-1f', zIndex: 0, label: '1F 外城平民层', shortCode: '1F', role: 'outer', radiusRatio: 1.0 },
              { id: 'floor-2f', zIndex: 1, label: '2F 商业与公会层', shortCode: '2F', role: 'commercial', radiusRatio: 0.72 },
              { id: 'floor-3f', zIndex: 2, label: '3F 星辉王宫层', shortCode: '3F', role: 'citadel', radiusRatio: 0.48 },
            ],
            landmarks: [
              { id: 'zl_1', name: '冒险者公会', category: 'adventurer_guild', tierId: 'floor-1f', size: 'large' },
              { id: 'zl_2', name: '炼金术师公会', category: 'alchemy_guild', tierId: 'floor-2f', size: 'large' },
              { id: 'zl_3', name: '星辉王宫', category: 'palace', tierId: 'floor-3f', size: 'monumental' },
            ],
            namedStreets: [
              { id: 'zst_1', name: '老酒馆街', tierId: 'floor-1f', kind: 'street' },
              { id: 'zst_2', name: '白银商业大道', tierId: 'floor-2f', kind: 'arterial' },
            ],
          }),
        ),
    });

    expect(aiRes.ok).toBe(true);
    expect(aiRes.blueprint).toBeDefined();

    const doc = generateSettlementStreetMap({
      seed: 'phase6-zero-leak-city-01',
      title: '零泄露王都',
      settlementKind: 'capital',
      scaleKind: 'settlement',
      cityBlueprint: aiRes.blueprint,
    });
    expect(validateDocument(doc).ok).toBe(true);

    const scene = buildRenderScene(doc);
    const baseMap = mapDocumentToBaseMap(doc, scene, { worldKey: 'main::zero_leak_city' });
    expect(validateBaseMapDocument(baseMap).ok).toBe(true);

    const serializedResult = JSON.stringify(aiRes);
    const serializedBlueprint = JSON.stringify(aiRes.blueprint);
    const serializedDoc = serializeDocument(doc);
    const serializedBlueprintExt = JSON.stringify(doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY]);
    const serializedBaseMap = JSON.stringify(baseMap);

    expect(serializedResult).not.toContain(MOCK_CITY_PLANNER_KEY);
    expect(serializedBlueprint).not.toContain(MOCK_CITY_PLANNER_KEY);
    expect(serializedDoc).not.toContain(MOCK_CITY_PLANNER_KEY);
    expect(serializedBlueprintExt).not.toContain(MOCK_CITY_PLANNER_KEY);
    expect(serializedBaseMap).not.toContain(MOCK_CITY_PLANNER_KEY);
  });
});
