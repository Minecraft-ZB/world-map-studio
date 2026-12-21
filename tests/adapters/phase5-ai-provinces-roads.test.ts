/**
 * World Map Studio — Phase 5 AI Extraction Tests:
 * Secondary Administrative Provinces, Curved Multi-Waypoint Roads (3~8 waypoints),
 * and Automatic Post-Chunk Global Road-Completion Tracking Pass (`isRoadPass: true`).
 *
 * 100% offline deterministic Node / Vitest tests — zero real network or browser Canvas.
 */

import { describe, expect, it } from 'vitest';
import {
  AI_MACRO_MAX_OUTPUT_EDGE,
  AI_ROAD_PASS_LABEL,
  buildAiExtractionPrompt,
  buildAiRoadCompletionPrompt,
  parseAiMapExtractResponse,
  planAiExtractMergeMutations,
  planAiLosslessGridChunks,
  runAutoAiMapExtraction,
  type AiAutoExtractionChunkResult,
  type AiAutoExtractionProgress,
  type AiStepImageRenderRequest,
  type AiVisionProviderConfig,
} from '../../src/adapters';
import {
  applyMutation,
  buildRenderScene,
  createUndoManager,
  generateDocument,
} from '../../src/engine';
import {
  validateDocument,
  type BBox,
  type MapDocumentV1,
  type SingleWorldMutation,
  type Vec2,
} from '../../src/schema';

/* -------------------------------------------------------------------------- */
/* Offline Test Helpers                                                       */
/* -------------------------------------------------------------------------- */

const MOCK_VISION_KEY = 'mock-phase5-vision-token-alpha';
const MOCK_RELAY_URL = 'https://mock-phase5-relay.example.test/v1';
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function makeOpenAiOkResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-phase5-mock',
      choices: [{ index: 0, message: { role: 'assistant', content } }],
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    },
  );
}

function createCleanBackdropDoc(seed = 'phase5-ai-backdrop'): MapDocumentV1 {
  const doc = generateDocument(seed, {
    template: 'blank-ocean',
    cellCount: 320,
    realmCount: 0,
    settlementDensity: 0,
  });
  doc.view.themeId = 'tracing-overlay';
  doc.view.backdrop = {
    assetId: 'bd_ai_phase5',
    hash: 'e'.repeat(64),
    mimeType: 'image/png',
    width: 4200,
    height: 2200,
    byteSize: 3_100_000,
    opacity: 1,
    brightness: 1,
    bounds: [0, 0, 1600, 1000],
  };
  return doc;
}

function makeRectCW(x0: number, y0: number, x1: number, y1: number): Vec2[] {
  return [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
    [x0, y0],
  ];
}

/* -------------------------------------------------------------------------- */
/* Test Suite                                                                 */
/* -------------------------------------------------------------------------- */

describe('Phase 5: AI Secondary Provinces, Curved Waypoints & Global Road-Completion Tracking Pass', () => {
  it('builds extraction prompts instructing provinces schema and 3~8 curved waypoints (plus dedicated road-pass prompt)', () => {
    const worldBounds: BBox = [0, 0, 1600, 1000];
    const prompt = buildAiExtractionPrompt(worldBounds, {
      chunkLabel: 'R1C1 (西北部)',
      chunkBounds: [0, 0, 800, 500],
      worldbookHints: '铁关王国、白河省、铁关王城、翡翠港',
    });

    // Must explicitly request `provinces` with `realmName`
    expect(prompt).toContain('"provinces"');
    expect(prompt).toContain('"realmName"');
    expect(prompt).toContain('二级行省');

    // Must explicitly instruct 3~8 curved waypoints and warn against 2-point straight lines
    expect(prompt).toMatch(/3\s*~\s*8/);
    expect(prompt).toContain('waypoints');
    expect(prompt).toContain('弯曲');

    // Dedicated road-completion prompt feeds full settlement coordinates and existing pairs
    const roadPrompt = buildAiRoadCompletionPrompt(
      worldBounds,
      [
        { name: '铁关王城', kind: 'capital', position: [300, 260], realmName: '铁关王国' },
        { name: '翡翠港', kind: 'port', position: [960, 480], realmName: '铁关王国' },
        { name: '东岭矿镇', kind: 'town', position: [1280, 320] },
      ],
      { existingRoutePairs: ['铁关王城—翡翠港'] },
    );
    expect(roadPrompt).toContain('全图道路补全追踪');
    expect(roadPrompt).toContain('铁关王城: [300, 260]');
    expect(roadPrompt).toContain('翡翠港: [960, 480]');
    expect(roadPrompt).toContain('东岭矿镇: [1280, 320]');
    expect(roadPrompt).toContain('铁关王城—翡翠港');
    expect(roadPrompt).toMatch(/3\s*~\s*8/);
  });

  it('parses & merges provinces (auto realmId link, same-name dedup, locked protection) and preserves curved multi-point waypoints with 1-step undo()', () => {
    const worldBounds: BBox = [0, 0, 1600, 1000];
    const initialDoc = createCleanBackdropDoc('phase5-ai-parse-merge');

    // Pre-seed an existing realm, one existing unlocked province, and one LOCKED province
    const seeded = applyMutation(initialDoc, {
      type: 'world:batch',
      mutations: [
        {
          type: 'realm:create',
          realm: {
            id: 'realm_iron',
            name: '铁关王国',
            type: 'kingdom',
            color: '#4A7C9B',
            labelAnchor: [420, 420],
            allowAnyCanvas: true,
          },
        },
        {
          type: 'realm:addPolygon',
          realmId: 'realm_iron',
          ring: makeRectCW(80, 100, 820, 720),
          mode: 'replace',
          subtractOthers: false,
        },
        {
          type: 'province:create',
          province: {
            id: 'prov_existing_open',
            name: '白河省',
            realmId: 'realm_iron',
            polygons: [[makeRectCW(120, 160, 340, 380)]],
          },
        },
        {
          type: 'province:create',
          province: {
            id: 'prov_existing_locked',
            name: '圣盾特区',
            realmId: 'realm_iron',
            polygons: [[makeRectCW(120, 460, 320, 640)]],
            notes: '手绘精修边界不可覆盖',
            locked: true,
          },
        },
      ],
    });
    const baseDoc = seeded.document;
    const baseScene = seeded.scene;
    const lockedPolyBefore = structuredClone(
      baseDoc.layers.provinces!.find((p) => p.id === 'prov_existing_locked')!.polygons,
    );
    const undoManager = createUndoManager(baseDoc, 20);

    // AI response with Markdown fence, prototype-pollution key, provinces (new named, new spatial-inferred,
    // same-name dedup expansion, locked collision), settlements, and curved 5-point road (in reversed waypoint order!)
    const aiRawResponse = `
已识别完成，结果如下：
\`\`\`json
{
  "__proto__": { "polluted": true },
  "realms": [
    {
      "name": "赤沙帝国",
      "type": "empire",
      "color": "#C85A53",
      "polygon": [[900, 140], [1480, 140], [1480, 760], [900, 760]]
    }
  ],
  "provinces": [
    {
      "name": "白河省",
      "realmName": "铁关王国",
      "polygon": [[280, 200], [460, 200], [460, 400], [280, 400]],
      "summary": "跨分块合并扩展区"
    },
    {
      "name": "圣盾特区",
      "realmName": "铁关王国",
      "polygon": [[100, 440], [400, 440], [400, 680], [100, 680]],
      "summary": "试图覆盖锁定省"
    },
    {
      "name": "炎砂行省",
      "realmName": "赤沙帝国",
      "color": "#D47A72",
      "polygon": [[940, 180], [1360, 180], [1360, 460], [940, 460]]
    },
    {
      "name": "隐林州",
      "polygon": [[500, 180], [740, 180], [740, 420], [500, 420]]
    }
  ],
  "settlements": [
    { "name": "铁关王城", "kind": "capital", "position": [320, 300], "realmName": "铁关王国" },
    { "name": "炎砂都城", "kind": "capital", "position": [1120, 320], "realmName": "赤沙帝国" }
  ],
  "routes": [
    {
      "name": "铁砂丝绸大道",
      "kind": "road",
      "fromName": "铁关王城",
      "toName": "炎砂都城",
      "waypoints": [
        [1116, 322],
        [940, 385],
        [720, 260],
        [520, 345],
        [324, 298]
      ]
    }
  ]
}
\`\`\`
`;

    const parsed = parseAiMapExtractResponse(aiRawResponse, worldBounds);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    // Prototype pollution check
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(parsed.stats.provinceCount).toBe(4);
    expect(parsed.payload.provinces).toHaveLength(4);
    expect(parsed.payload.routes[0].waypoints).toHaveLength(5);

    // Plan merge mutations
    const plan = planAiExtractMergeMutations(baseDoc, baseScene, parsed.payload);
    expect(plan.stats.provincesCreated).toBe(2); // 炎砂行省 + 隐林州
    expect(plan.stats.provincesUpdated).toBe(1); // 白河省 (same-name deduped & merged)
    expect(plan.warnings.some((w) => w.includes('圣盾特区') && w.includes('已锁定'))).toBe(true);

    const applied = applyMutation(baseDoc, plan.mutation);
    undoManager.push(applied.document);
    expect(validateDocument(applied.document).ok).toBe(true);

    const finalProvs = applied.document.layers.provinces!;
    // Total provinces: 白河省 (merged, not duplicated), 圣盾特区 (locked), 炎砂行省, 隐林州 = 4
    expect(finalProvs).toHaveLength(4);

    // Same-name dedup: 白河省 fused into 1 clean polygon and got notes enriched
    const whiteRiver = finalProvs.find((p) => p.id === 'prov_existing_open')!;
    expect(whiteRiver.polygons).toHaveLength(1);
    expect(whiteRiver.notes).toBe('跨分块合并扩展区');

    // Locked province completely preserved
    const lockedProv = finalProvs.find((p) => p.id === 'prov_existing_locked')!;
    expect(lockedProv.polygons).toEqual(lockedPolyBefore);
    expect(lockedProv.notes).toBe('手绘精修边界不可覆盖');

    // Auto realmId linking: 炎砂行省 linked by realmName to newly created 赤沙帝国; 隐林州 inferred spatially to realm_iron!
    const crimsonRealm = applied.document.layers.realms.find((r) => r.name === '赤沙帝国')!;
    expect(crimsonRealm).toBeDefined();
    expect(finalProvs.find((p) => p.name === '炎砂行省')?.realmId).toBe(crimsonRealm.id);
    expect(finalProvs.find((p) => p.name === '隐林州')?.realmId).toBe('realm_iron');

    // Curved 5-point road re-oriented from->to, snapped to endpoints, preserving ALL 3 interior curved waypoints
    expect(applied.document.layers.routes).toHaveLength(1);
    const road = applied.document.layers.routes[0];
    expect(road.waypoints).toHaveLength(5);
    expect(road.waypoints[0]).toEqual([320, 300]); // snapped to 铁关王城
    expect(road.waypoints[1]).toEqual([520, 345]); // interior bend preserved
    expect(road.waypoints[2]).toEqual([720, 260]); // interior bend preserved
    expect(road.waypoints[3]).toEqual([940, 385]); // interior bend preserved
    expect(road.waypoints[4]).toEqual([1120, 320]); // snapped to 炎砂都城

    // Single-step undo() reverts all realms, provinces, settlements, and routes cleanly
    const reverted = undoManager.undo()!;
    expect(reverted.layers.realms).toHaveLength(1);
    expect(reverted.layers.provinces).toHaveLength(2);
    expect(reverted.layers.settlements).toHaveLength(0);
    expect(reverted.layers.routes).toHaveLength(0);
  });

  it('auto-appends global road-completion tracking pass (isRoadPass: true) in hd-chunks mode when >= 2 settlements are discovered, feeding full catalog and streaming deduped curved roads', async () => {
    const worldBounds: BBox = [0, 0, 1600, 1000];
    const config: AiVisionProviderConfig = {
      provider: 'openai-compatible',
      baseUrl: MOCK_RELAY_URL,
      apiKey: MOCK_VISION_KEY,
      model: 'gpt-4o',
      concurrency: 2,
    };

    // 4200x2200 -> 1 macro + 2 lossless 1:1 chunks (R1C1, R1C2) + 1 auto road pass = 4 steps
    const plannedChunks = planAiLosslessGridChunks(4200, 2200, worldBounds);
    expect(plannedChunks).toHaveLength(2);

    const initialDoc = createCleanBackdropDoc('phase5-auto-road-pass');
    const undoManager = createUndoManager(initialDoc, 20);
    let workingDoc = initialDoc;
    let workingScene = buildRenderScene(workingDoc);
    const collectedMutations: SingleWorldMutation[] = [];

    const renderLog: AiStepImageRenderRequest[] = [];
    const chunkResults: AiAutoExtractionChunkResult[] = [];
    const progressLog: AiAutoExtractionProgress[] = [];
    let capturedRoadPassPrompt = '';

    const summary = await runAutoAiMapExtraction({
      config,
      mode: 'hd-chunks',
      sourceImage: { width: 4200, height: 2200 } as unknown as CanvasImageSource,
      sourceWidth: 4200,
      sourceHeight: 2200,
      worldBounds,
      // enableRoadPass omitted -> defaults to true!
      retryDelaysMs: [5, 10],
      imageRenderer: async (req) => {
        renderLog.push(req);
        if (req.isRoadPass) {
          expect(req.isMacro).toBe(false);
          expect(req.chunkLabel).toBe(AI_ROAD_PASS_LABEL);
          expect(req.maxOutputEdge).toBe(AI_MACRO_MAX_OUTPUT_EDGE);
        } else if (!req.isMacro) {
          expect(req.maxOutputEdge).toBeUndefined();
        }
        return `data:image/jpeg;base64,${TINY_PNG_B64}`;
      },
      fetchImpl: async (_url, init) => {
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ content?: Array<{ text?: string }> }>;
        };
        const promptText = parsedBody.messages?.[0]?.content?.[0]?.text ?? '';

        if (promptText.includes('全图道路补全追踪')) {
          capturedRoadPassPrompt = promptText;
          return makeOpenAiOkResponse(
            JSON.stringify({
              realms: [],
              provinces: [],
              settlements: [],
              routes: [
                // Duplicate route already discovered in macro -> must be deduplicated
                {
                  name: '王城北道',
                  kind: 'road',
                  fromName: '铁关王城',
                  toName: '霜狼哨所',
                  waypoints: [
                    [280, 260],
                    [310, 380],
                    [340, 480],
                  ],
                },
                // Cross-chunk curved highway linking west chunk town to east chunk port!
                {
                  name: '横贯大陆商道',
                  kind: 'road',
                  fromName: '铁关王城',
                  toName: '翡翠东港',
                  waypoints: [
                    [280, 260],
                    [560, 210],
                    [860, 340],
                    [1140, 410],
                    [1360, 460],
                  ],
                },
              ],
            }),
          );
        }

        if (promptText.includes('宏观总览')) {
          return makeOpenAiOkResponse(
            JSON.stringify({
              realms: [
                {
                  name: '铁关王国',
                  type: 'kingdom',
                  polygon: [
                    [100, 120],
                    [1460, 120],
                    [1460, 760],
                    [100, 760],
                  ],
                },
              ],
              provinces: [
                {
                  name: '王畿行省',
                  realmName: '铁关王国',
                  polygon: [
                    [140, 160],
                    [620, 160],
                    [620, 620],
                    [140, 620],
                  ],
                },
              ],
              settlements: [
                { name: '铁关王城', kind: 'capital', position: [280, 260], realmName: '铁关王国' },
                { name: '霜狼哨所', kind: 'fortress', position: [340, 480], realmName: '铁关王国' },
              ],
              routes: [
                {
                  name: '王城北道',
                  kind: 'road',
                  fromName: '铁关王城',
                  toName: '霜狼哨所',
                  waypoints: [
                    [280, 260],
                    [305, 370],
                    [340, 480],
                  ],
                },
              ],
            }),
          );
        }

        if (promptText.includes('R1C1')) {
          return makeOpenAiOkResponse(
            JSON.stringify({
              realms: [],
              provinces: [],
              settlements: [
                { name: '西岭矿镇', kind: 'town', position: [520, 340], realmName: '铁关王国' },
              ],
              routes: [],
            }),
          );
        }

        // R1C2 (east chunk)
        return makeOpenAiOkResponse(
          JSON.stringify({
            realms: [],
            provinces: [],
            settlements: [
              { name: '翡翠东港', kind: 'port', position: [1360, 460], realmName: '铁关王国' },
            ],
            routes: [],
          }),
        );
      },
      onChunkResult: (res) => {
        chunkResults.push(res);
        const plan = planAiExtractMergeMutations(workingDoc, workingScene, res.payload);
        if (plan.mutation.mutations.length > 0) {
          const applied = applyMutation(workingDoc, plan.mutation, { recordLog: false });
          workingDoc = applied.document;
          workingScene = applied.scene;
          collectedMutations.push(...plan.mutation.mutations);
        }
      },
      onProgress: (p) => progressLog.push(p),
    });

    // Total steps = 1 macro + 2 chunks + 1 global road pass = 4
    expect(summary.status).toBe('completed');
    expect(summary.totalSteps).toBe(4);
    expect(summary.completedSteps).toBe(4);
    expect(summary.failedSteps).toBe(0);
    expect(summary.discoveredProvinces).toBe(1);
    expect(summary.discoveredSettlements).toBe(4);

    // Road pass ran strictly last with isRoadPass: true and 'roads' progress phase
    expect(renderLog).toHaveLength(4);
    expect(renderLog[3].isRoadPass).toBe(true);
    expect(chunkResults).toHaveLength(4);
    expect(chunkResults[3].isRoadPass).toBe(true);
    expect(progressLog.some((p) => p.phase === 'roads')).toBe(true);

    // Road pass prompt received ALL aggregated settlements across macro + R1C1 + R1C2 + existing pair hint
    expect(capturedRoadPassPrompt).toContain('铁关王城: [280, 260]');
    expect(capturedRoadPassPrompt).toContain('霜狼哨所: [340, 480]');
    expect(capturedRoadPassPrompt).toContain('西岭矿镇: [520, 340]');
    expect(capturedRoadPassPrompt).toContain('翡翠东港: [1360, 460]');
    expect(capturedRoadPassPrompt).toContain('铁关王城—霜狼哨所');

    // Cross-chunk curved road merged cleanly while duplicate 王城北道 was skipped
    expect(validateDocument(workingDoc).ok).toBe(true);
    expect(workingDoc.layers.provinces).toHaveLength(1);
    expect(workingDoc.layers.routes).toHaveLength(2);
    const crossChunkRoad = workingDoc.layers.routes.find((r) => r.name === '横贯大陆商道')!;
    expect(crossChunkRoad).toBeDefined();
    expect(crossChunkRoad.waypoints).toHaveLength(5);
    expect(crossChunkRoad.waypoints[2]).toEqual([860, 340]);

    // Unified single-step undo rolls back entire multi-chunk + road-pass session cleanly
    undoManager.push(workingDoc);
    expect(collectedMutations.length).toBeGreaterThan(0);
    const reverted = undoManager.undo()!;
    expect(reverted.layers.realms).toHaveLength(0);
    expect(reverted.layers.provinces ?? []).toHaveLength(0);
    expect(reverted.layers.settlements).toHaveLength(0);
    expect(reverted.layers.routes).toHaveLength(0);
  });

  it('does NOT trigger road-completion pass when discovered settlements < 2 or when enableRoadPass is false, and handles empty road-pass response cleanly', async () => {
    const worldBounds: BBox = [0, 0, 1600, 1000];
    const config: AiVisionProviderConfig = {
      provider: 'openai-compatible',
      baseUrl: MOCK_RELAY_URL,
      apiKey: MOCK_VISION_KEY,
      model: 'gpt-4o',
      concurrency: 2,
    };

    // Case A: Only 1 settlement discovered (< 2) -> road pass MUST NOT trigger (1 macro + 2 chunks = 3 steps)
    const renderA: AiStepImageRenderRequest[] = [];
    const summaryLessThan2 = await runAutoAiMapExtraction({
      config,
      mode: 'hd-chunks',
      sourceImage: { width: 4200, height: 2200 } as unknown as CanvasImageSource,
      sourceWidth: 4200,
      sourceHeight: 2200,
      worldBounds,
      retryDelaysMs: [5],
      imageRenderer: async (req) => {
        renderA.push(req);
        return `data:image/jpeg;base64,${TINY_PNG_B64}`;
      },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ content?: Array<{ text?: string }> }>;
        };
        const text = body.messages?.[0]?.content?.[0]?.text ?? '';
        if (text.includes('宏观总览')) {
          return makeOpenAiOkResponse(
            JSON.stringify({
              realms: [],
              provinces: [],
              settlements: [{ name: '孤岛灯塔', kind: 'landmark', position: [400, 400] }],
              routes: [],
            }),
          );
        }
        return makeOpenAiOkResponse(
          JSON.stringify({ realms: [], provinces: [], settlements: [], routes: [] }),
        );
      },
    });
    expect(summaryLessThan2.status).toBe('completed');
    expect(summaryLessThan2.totalSteps).toBe(3);
    expect(summaryLessThan2.completedSteps).toBe(3);
    expect(renderA.some((r) => r.isRoadPass)).toBe(false);

    // Case B: >= 2 settlements discovered, but enableRoadPass: false -> road pass MUST NOT trigger
    const renderB: AiStepImageRenderRequest[] = [];
    const summaryDisabled = await runAutoAiMapExtraction({
      config,
      mode: 'hd-chunks',
      sourceImage: { width: 4200, height: 2200 } as unknown as CanvasImageSource,
      sourceWidth: 4200,
      sourceHeight: 2200,
      worldBounds,
      enableRoadPass: false,
      retryDelaysMs: [5],
      imageRenderer: async (req) => {
        renderB.push(req);
        return `data:image/jpeg;base64,${TINY_PNG_B64}`;
      },
      fetchImpl: async () =>
        makeOpenAiOkResponse(
          JSON.stringify({
            realms: [],
            provinces: [],
            settlements: [
              { name: '南岸城', kind: 'city', position: [300, 300] },
              { name: '北岭镇', kind: 'town', position: [900, 420] },
            ],
            routes: [],
          }),
        ),
    });
    expect(summaryDisabled.status).toBe('completed');
    expect(summaryDisabled.totalSteps).toBe(3);
    expect(summaryDisabled.completedSteps).toBe(3);
    expect(renderB.some((r) => r.isRoadPass)).toBe(false);

    // Case C: Road pass validly returns empty `{ realms: [], provinces: [], settlements: [], routes: [] }` -> completes without error
    const resultsC: AiAutoExtractionChunkResult[] = [];
    const summaryEmptyRoadPass = await runAutoAiMapExtraction({
      config,
      mode: 'hd-chunks',
      sourceImage: { width: 4200, height: 2200 } as unknown as CanvasImageSource,
      sourceWidth: 4200,
      sourceHeight: 2200,
      worldBounds,
      enableRoadPass: true,
      retryDelaysMs: [5],
      imageRenderer: async () => `data:image/jpeg;base64,${TINY_PNG_B64}`,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ content?: Array<{ text?: string }> }>;
        };
        const text = body.messages?.[0]?.content?.[0]?.text ?? '';
        if (text.includes('全图道路补全追踪')) {
          return makeOpenAiOkResponse(
            JSON.stringify({ realms: [], provinces: [], settlements: [], routes: [] }),
          );
        }
        return makeOpenAiOkResponse(
          JSON.stringify({
            realms: [],
            provinces: [],
            settlements: [
              { name: '东港城', kind: 'port', position: [360, 320] },
              { name: '西关堡', kind: 'fortress', position: [1080, 420] },
            ],
            routes: [],
          }),
        );
      },
      onChunkResult: (res) => resultsC.push(res),
    });
    expect(summaryEmptyRoadPass.status).toBe('completed');
    expect(summaryEmptyRoadPass.totalSteps).toBe(4);
    expect(summaryEmptyRoadPass.completedSteps).toBe(4);
    expect(summaryEmptyRoadPass.failedSteps).toBe(0);
    expect(resultsC[3].isRoadPass).toBe(true);
    expect(resultsC[3].payload.routes).toEqual([]);
  });
});
