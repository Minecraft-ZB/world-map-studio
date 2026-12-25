/**
 * World Map Studio v0.3.0 — Phase 20 Wave 3 Stage A Gate 0 Contract Suite
 *
 * Shift-Left TDD Red Proof:
 *   Every single `it(...)` block in this suite encodes an exact Wave 3 Stage A behavioral,
 *   geometric, cartographic, urban-morphology, or runtime parity contract that MUST FAIL
 *   with a genuine behavioral assertion failure on HEAD (`f6178f1`) and turn 100% GREEN
 *   once Stage A lands — with ZERO edits to this file.
 *
 * Domains Covered (11 crisp contract blocks):
 *   1.  [WORLD-P1-1] Monotonic downhill rivers, zero sea-overhang mouths, inland lake
 *                    hydrology & terrain:modify brush river re-routing
 *   2.  [WORLD-P1-2] Delaunay-interpolated contours (0 multi-level stacking) & 100%
 *                    downhill peak hachures
 *   3.  [WORLD-P1-3 & WORLD-P3-1] Relief stamps land/river clipping & 'volcano' Canvas + SVG
 *   4.  [WORLD-P2-1/2/3] Procedural provinces, 2–5 cell cross-sea exclave cleanup &
 *                        organic non-mold single-continent diversity
 *   5.  [FIT-P1-1] Localized-window polygon boolean (0% far-coast drift) & watertight border
 *   6.  [FIT-P1-2] AI 2×2 / hd-chunks deterministic merge, concave bay refinement,
 *                  sub-chunk coord mapping & cross-chunk road stitching
 *   7.  [HOUSE-P1-2/3/4] Trapezoidal curved-street frontage, parallel ridges, siheyuan cap,
 *                        min edge filter & acute-corner / inner-wall void tightening
 *   8.  [HOUSE-P2-1/2] Micro-elevation + arterial-driven 6-zone allocation, composite
 *                      landmarks / tightened precinct & >= 600% ultra-micro LOD (0 'evenodd')
 *   9.  [ARCH-P1-4] Slim offline runtime < 250 KB, zero React/Zod/engine bloat & pure Node
 *                   headless `import('./src/sdk.ts')`
 *  10.  [ARCH-P0-3] RuntimeMapRenderer feature parity (city 3-tier LOD, 24x zoom, zero
 *                   '无主荒原' leak, provinces, relief stamps, colored contours, Z layers,
 *                   backdrop tile pyramid)
 *  11.  [ROUTE-P1-5] Curved `air_lane` `progress` arc-length slicing (no mid-flight plunge)
 *
 * 100% generic fictional open-source fixtures — zero private paths, zero private names,
 * zero private IPs, zero native dialogs.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  planAiExtractMergeMutations,
  runAutoAiMapExtraction,
  type AiAutoExtractionChunkResult,
  type AiMapExtractPayload,
  type AiStepImageRenderRequest,
  type AiVisionProviderConfig,
} from '../../src/adapters';
import {
  createDefaultWorldMapLayerMask,
  evaluateWorldAtTick,
  mapDocumentToBaseMap,
  type BaseMapDocument,
  type WorldMapSnapshotAtTick,
} from '../../src/bridge';
import {
  CITY_BLUEPRINT_PRESETS,
  applyMutation,
  buildRenderScene,
  generateDocument,
  generateSettlementStreetMap,
  mergeRealmPolygons,
  sampleTerrainAtPoint,
  subtractRealmOverlap,
  synthesizeFineUrbanBuildings,
} from '../../src/engine';
import {
  dist,
  pointInPolygon,
  pointToSegmentDistance,
  polygonArea,
  polygonCentroid,
} from '../../src/engine/geometry';
import { signedRingArea } from '../../src/engine/polygonBoolean';
import {
  buildAirLaneGeometry,
  buildReliefStampLayout,
  buildReliefStampsSvg,
  drawReliefStampsCanvas,
  drawRoutes,
  exportToSvg,
  renderStreetLayoutToContext,
  resolveElevationContourColor,
} from '../../src/renderer';
import {
  RuntimeMapRenderer,
  mountWorldMap,
  type RuntimeRenderOptions,
} from '../../src/runtime';
import {
  createDefaultLayerVisibility,
  createDefaultWorldZLayers,
  type BBox,
  type ContinentTemplate,
  type FineUrbanBuildingSynthesisResult,
  type MapDocumentV1,
  type RenderScene,
  type RenderedCoastline,
  type RouteEntity,
  type StreetBlockZone,
  type StreetLayoutScene,
  type StreetMicroContourLevel,
  type Vec2,
} from '../../src/schema';
import { getThemeTokens } from '../../src/themes';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');
const TEST_TIMEOUT = 15_000;

/* -------------------------------------------------------------------------- */
/* Forward-Compatible Wave 3 Stage A Contract Helper Types                    */
/* -------------------------------------------------------------------------- */

type SceneLake = RenderedCoastline;
type SceneLakeWithHydrology = SceneLake & {
  hydrologyType?: 'exorheic' | 'endorheic_salt';
  outletRiverId?: string;
};

type RouteEntityWithProgress = RouteEntity & {
  progress?: number;
};

type RuntimeRenderOptionsWithWave3 = RuntimeRenderOptions & {
  activeZLayerId?: string;
  tileBitmaps?: Map<string, unknown>;
};

type StreetBlockZoneWithElevation = StreetBlockZone & {
  microElevationMeters?: number;
};

type AiExtractMergeOptionsWithWave3 = Parameters<typeof planAiExtractMergeMutations>[3] & {
  chunkBounds?: BBox;
  isMacro?: boolean;
};

type AiChunkResultWithBounds = AiAutoExtractionChunkResult & {
  chunkBounds?: BBox;
  worldBounds?: BBox;
};

/* -------------------------------------------------------------------------- */
/* Shared Geometry, City Cache & Recording Canvas / Mock DOM Harnesses        */
/* -------------------------------------------------------------------------- */

function openRing(ring: readonly Vec2[]): Vec2[] {
  const n = ring.length;
  if (n > 1) {
    const a = ring[0];
    const b = ring[n - 1];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) <= 1e-6) {
      return ring.slice(0, n - 1);
    }
  }
  return ring.slice();
}

function minDistToRingEdges(pt: Vec2, ring: readonly Vec2[]): number {
  const open = openRing(ring);
  const n = open.length;
  if (n < 2) return Infinity;
  let best = Infinity;
  for (let i = 0; i < n; i += 1) {
    const d = pointToSegmentDistance(pt, open[i], open[(i + 1) % n]);
    if (d < best) best = d;
  }
  return best;
}

function multiPolygonTotalArea(polys: readonly Vec2[][][]): number {
  let total = 0;
  for (const poly of polys) {
    for (let r = 0; r < poly.length; r += 1) {
      const a = polygonArea(poly[r]);
      total += r === 0 ? a : -a;
    }
  }
  return Math.max(0, total);
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) sum += values[i];
  return sum / values.length;
}

interface CachedCityFixture {
  doc: MapDocumentV1;
  scene: RenderScene;
  layout: StreetLayoutScene;
  synthesized: FineUrbanBuildingSynthesisResult;
}

const cityFixtureCache = new Map<string, CachedCityFixture>();

function getPresetCityFixture(presetId: string, seed = `wave3-gate0-${presetId}`): CachedCityFixture {
  const key = `${presetId}::${seed}`;
  const cached = cityFixtureCache.get(key);
  if (cached) return cached;

  const preset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === presetId);
  if (!preset) {
    throw new Error(`Missing built-in city blueprint preset: ${presetId}`);
  }
  const doc = generateSettlementStreetMap({
    seed,
    title: preset.blueprint.title ?? preset.name,
    scaleKind: 'settlement',
    settlementKind: preset.blueprint.settlementKind ?? 'capital',
    cityBlueprint: preset.blueprint,
    themeId: 'parchment-fantasy',
  });
  const scene = buildRenderScene(doc);
  if (!scene.streetLayout) {
    throw new Error(`Preset "${presetId}" produced no streetLayout`);
  }
  const synthesized = synthesizeFineUrbanBuildings(
    scene.streetLayout,
    scene.streetLayout.fineBuildingSeed ?? seed,
  );
  const entry: CachedCityFixture = { doc, scene, layout: scene.streetLayout, synthesized };
  cityFixtureCache.set(key, entry);
  return entry;
}

interface RecordedStrokePath {
  points: Vec2[];
  strokeStyle: string;
  lineWidth: number;
  lineDash: number[];
}

interface RecordingCanvasSpy {
  ctx: CanvasRenderingContext2D;
  getDrawOps(): number;
  getFillOps(): number;
  getStrokeOps(): number;
  getEvenOddCalls(): number;
  drawnTexts: string[];
  strokeStyles: Set<string>;
  fillStyles: Set<string>;
  strokedPaths: RecordedStrokePath[];
  drawnImages: unknown[];
  observedScales: number[];
}

function createRecordingCanvasSpy(): RecordingCanvasSpy {
  let drawOps = 0;
  let fillOps = 0;
  let strokeOps = 0;
  let evenOddCalls = 0;

  const drawnTexts: string[] = [];
  const strokeStyles = new Set<string>();
  const fillStyles = new Set<string>();
  const strokedPaths: RecordedStrokePath[] = [];
  const drawnImages: unknown[] = [];
  const observedScales: number[] = [];

  let currentStrokeStyle = '#000000';
  let currentFillStyle = '#000000';
  let currentLineWidth = 1;
  let currentLineDash: number[] = [];
  let activeSubpaths: Vec2[][] = [];
  let currentSubpath: Vec2[] | null = null;

  type Mat2D = [number, number, number, number, number, number];
  let mat: Mat2D = [1, 0, 0, 1, 0, 0];
  const stack: Array<{
    mat: Mat2D;
    strokeStyle: string;
    fillStyle: string;
    lineWidth: number;
    lineDash: number[];
  }> = [];

  const toWorld = (x: number, y: number): Vec2 => [
    mat[0] * x + mat[2] * y + mat[4],
    mat[1] * x + mat[3] * y + mat[5],
  ];

  const multiply = (a: Mat2D, b: Mat2D): Mat2D => [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];

  const grad = { addColorStop() {} };

  const mockCtx = {
    canvas: { width: 1600, height: 1000 },
    get strokeStyle() {
      return currentStrokeStyle;
    },
    set strokeStyle(v: unknown) {
      currentStrokeStyle = typeof v === 'string' ? v : String(v);
    },
    get fillStyle() {
      return currentFillStyle;
    },
    set fillStyle(v: unknown) {
      currentFillStyle = typeof v === 'string' ? v : String(v);
    },
    get lineWidth() {
      return currentLineWidth;
    },
    set lineWidth(v: number) {
      currentLineWidth = Number(v);
    },
    globalAlpha: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    miterLimit: 10,
    lineDashOffset: 0,
    font: '12px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    shadowColor: 'transparent',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    globalCompositeOperation: 'source-over',
    save() {
      stack.push({
        mat: [...mat] as Mat2D,
        strokeStyle: currentStrokeStyle,
        fillStyle: currentFillStyle,
        lineWidth: currentLineWidth,
        lineDash: [...currentLineDash],
      });
    },
    restore() {
      const prev = stack.pop();
      if (prev) {
        mat = prev.mat;
        currentStrokeStyle = prev.strokeStyle;
        currentFillStyle = prev.fillStyle;
        currentLineWidth = prev.lineWidth;
        currentLineDash = prev.lineDash;
      }
    },
    setTransform(a: number, b: number, c: number, d: number, e: number, f: number) {
      mat = [a, b, c, d, e, f];
    },
    resetTransform() {
      mat = [1, 0, 0, 1, 0, 0];
    },
    translate(tx: number, ty: number) {
      mat = multiply(mat, [1, 0, 0, 1, tx, ty]);
    },
    scale(sx: number, sy: number) {
      if (Number.isFinite(sx) && sx > 0) observedScales.push(sx);
      mat = multiply(mat, [sx, 0, 0, sy, 0, 0]);
    },
    rotate(rad: number) {
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      mat = multiply(mat, [c, s, -s, c, 0, 0]);
    },
    clearRect() {},
    fillRect() {
      drawOps += 1;
      fillOps += 1;
      fillStyles.add(currentFillStyle.toLowerCase());
    },
    strokeRect() {
      drawOps += 1;
      strokeOps += 1;
      strokeStyles.add(currentStrokeStyle.toLowerCase());
    },
    rect() {
      drawOps += 1;
    },
    roundRect() {
      drawOps += 1;
    },
    beginPath() {
      activeSubpaths = [];
      currentSubpath = null;
    },
    closePath() {
      if (currentSubpath && currentSubpath.length >= 2) {
        currentSubpath.push([currentSubpath[0][0], currentSubpath[0][1]]);
      }
    },
    moveTo(x: number, y: number) {
      drawOps += 1;
      currentSubpath = [toWorld(x, y)];
      activeSubpaths.push(currentSubpath);
    },
    lineTo(x: number, y: number) {
      drawOps += 1;
      const pt = toWorld(x, y);
      if (!currentSubpath) {
        currentSubpath = [pt];
        activeSubpaths.push(currentSubpath);
      } else {
        currentSubpath.push(pt);
      }
    },
    quadraticCurveTo(_cpx: number, _cpy: number, x: number, y: number) {
      drawOps += 1;
      this.lineTo(x, y);
    },
    bezierCurveTo(
      _cp1x: number,
      _cp1y: number,
      _cp2x: number,
      _cp2y: number,
      x: number,
      y: number,
    ) {
      drawOps += 1;
      this.lineTo(x, y);
    },
    arc() {
      drawOps += 1;
    },
    ellipse() {
      drawOps += 1;
    },
    clip(rule?: string) {
      if (rule === 'evenodd') evenOddCalls += 1;
    },
    fill(rule?: string) {
      drawOps += 1;
      fillOps += 1;
      fillStyles.add(currentFillStyle.toLowerCase());
      if (rule === 'evenodd') evenOddCalls += 1;
    },
    stroke() {
      drawOps += 1;
      strokeOps += 1;
      strokeStyles.add(currentStrokeStyle.toLowerCase());
      for (const sp of activeSubpaths) {
        if (sp.length >= 2) {
          strokedPaths.push({
            points: sp.map((p): Vec2 => [p[0], p[1]]),
            strokeStyle: currentStrokeStyle,
            lineWidth: currentLineWidth,
            lineDash: [...currentLineDash],
          });
        }
      }
    },
    setLineDash(segments: number[]) {
      currentLineDash = Array.isArray(segments) ? [...segments] : [];
    },
    getLineDash() {
      return [...currentLineDash];
    },
    drawImage(img: unknown) {
      drawOps += 1;
      drawnImages.push(img);
    },
    createRadialGradient: () => grad,
    createLinearGradient: () => grad,
    createPattern: () => ({}),
    measureText: (txt: string) => ({ width: txt.length * 7 }),
    fillText(txt: string) {
      drawOps += 1;
      drawnTexts.push(txt);
    },
    strokeText(txt: string) {
      drawOps += 1;
      drawnTexts.push(txt);
    },
  };

  return {
    ctx: mockCtx as unknown as CanvasRenderingContext2D,
    getDrawOps: () => drawOps,
    getFillOps: () => fillOps,
    getStrokeOps: () => strokeOps,
    getEvenOddCalls: () => evenOddCalls,
    drawnTexts,
    strokeStyles,
    fillStyles,
    strokedPaths,
    drawnImages,
    observedScales,
  };
}

/* Minimal zero-dependency mock DOM for RuntimeMapRenderer / mountWorldMap */

class MockClassList {
  private set = new Set<string>();
  private owner: MockElement;

  constructor(owner: MockElement) {
    this.owner = owner;
  }

  public syncFromClassName(name: string): void {
    this.set = new Set(name.split(/\s+/).filter(Boolean));
  }

  public add(...tokens: string[]): void {
    for (const t of tokens) this.set.add(t);
    this.owner._classNameRaw = Array.from(this.set).join(' ');
  }

  public remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
    this.owner._classNameRaw = Array.from(this.set).join(' ');
  }

  public toggle(token: string, force?: boolean): boolean {
    const next = force !== undefined ? force : !this.set.has(token);
    if (next) this.add(token);
    else this.remove(token);
    return next;
  }

  public contains(token: string): boolean {
    return this.set.has(token);
  }
}

class MockElement {
  public readonly tagName: string;
  public _classNameRaw = '';
  public readonly classList: MockClassList;
  public readonly style: Record<string, string> = {};
  public readonly attributes = new Map<string, string>();
  public readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
  public readonly children: MockElement[] = [];
  public parentNode: MockElement | null = null;
  public ownerDocument: MockDocument;
  public hidden = false;
  public type = '';
  public value = '';
  public min = '';
  public max = '';
  public step = '';
  public checked = false;
  public selected = false;
  public title = '';
  public clientWidth = 960;
  public clientHeight = 600;
  public width = 0;
  public height = 0;
  private _textContent = '';
  public spy: RecordingCanvasSpy | null = null;

  constructor(tagName: string, ownerDocument: MockDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.classList = new MockClassList(this);
  }

  get className(): string {
    return this._classNameRaw;
  }

  set className(val: string) {
    this._classNameRaw = val;
    this.classList.syncFromClassName(val);
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join('');
  }

  set textContent(val: string) {
    this._textContent = val;
    if (val === '') {
      for (const child of this.children) child.parentNode = null;
      this.children.length = 0;
    }
  }

  public setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  public getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  public appendChild(child: MockElement): MockElement {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  public removeChild(child: MockElement): MockElement {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  public remove(): void {
    this.parentNode?.removeChild(this);
  }

  public addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  public removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  public dispatch(type: string, event: Record<string, unknown> = {}): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of Array.from(set)) {
      fn({ type, preventDefault: () => {}, ...event });
    }
  }

  public getBoundingClientRect() {
    return {
      left: 0,
      top: 0,
      width: this.clientWidth,
      height: this.clientHeight,
      right: this.clientWidth,
      bottom: this.clientHeight,
    };
  }

  public getContext(kind: string): CanvasRenderingContext2D | null {
    if (kind !== '2d') return null;
    if (!this.spy) {
      this.spy = createRecordingCanvasSpy();
    }
    return this.spy.ctx;
  }

  public findByClass(cls: string): MockElement | null {
    if (this.classList.contains(cls)) return this;
    for (const child of this.children) {
      const found = child.findByClass(cls);
      if (found) return found;
    }
    return null;
  }
}

class MockDocument {
  public createdCanvases: MockElement[] = [];

  public createElement(tagName: string): MockElement {
    const el = new MockElement(tagName, this);
    if (tagName.toLowerCase() === 'canvas') {
      this.createdCanvases.push(el);
    }
    return el;
  }
}

function stubMockDomEnvironment() {
  const mockDoc = new MockDocument();
  const windowListeners = new Map<string, Set<(ev: unknown) => void>>();

  class MockResizeObserver {
    public observe(): void {}
    public disconnect(): void {}
  }

  const mockWindow = {
    devicePixelRatio: 1,
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      windowListeners.get(type)?.delete(fn);
    },
  };

  vi.stubGlobal('document', mockDoc);
  vi.stubGlobal('window', mockWindow);
  vi.stubGlobal('ResizeObserver', MockResizeObserver);

  const container = mockDoc.createElement('div');
  container.clientWidth = 960;
  container.clientHeight = 600;

  return { mockDoc, container };
}

function makeOpenAiOkResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-wave3-mock',
      choices: [{ index: 0, message: { role: 'assistant', content } }],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

afterEach(() => {
  vi.unstubAllGlobals();
});

/* -------------------------------------------------------------------------- */
/* Phase 20 Wave 3 Stage A Contract Suite (11 Crisp `it(...)` Blocks)         */
/* -------------------------------------------------------------------------- */

describe('Phase 20 Wave 3 Stage A — World Hydrology, Contours, FIT, Houses & Runtime Parity', () => {
  /* ------------------------------------------------------------------------ */
  /* 1. [WORLD-P1-1] Rivers, Coastal Mouths, Inland Lakes & Brush Re-routing  */
  /* ------------------------------------------------------------------------ */
  it(
    '[WORLD-P1-1] guarantees monotonic downhill rivers, zero sea-overhang mouths, valid lake hydrology & brush peak re-routing',
    () => {
      const templates: readonly ContinentTemplate[] = [
        'single-continent',
        'archipelago',
        'inland-sea',
        'shattered',
      ];

      let totalRivers = 0;
      let totalLakes = 0;
      const uphillViolations: string[] = [];
      const seaOverhangMouths: string[] = [];
      const orphanedLakes: string[] = [];

      // 12 deterministic worlds across all 4 continent templates
      for (let i = 0; i < 12; i += 1) {
        const template = templates[i % templates.length];
        const seed = `wave3-hydro-${template}-${Math.floor(i / templates.length) + 1}`;
        const doc = generateDocument(seed, {
          template,
          cellCount: 2000,
          realmCount: 5,
          roughness: 0.62,
          moisture: 0.58,
        });
        const scene = buildRenderScene(doc);
        totalRivers += scene.rivers.length;
        totalLakes += scene.lakes.length;

        // 1a & 1b: Monotonic downhill vertices (0 uphill > 2m) & 0 sea-overhang mouths (> 0.5u)
        for (const river of scene.rivers) {
          if (river.points.length < 2) continue;

          let prevElev: number | null = null;
          for (let k = 0; k < river.points.length; k += 1) {
            const pt = river.points[k];
            const sample = sampleTerrainAtPoint(scene, pt[0], pt[1]);
            const elev = sample && sample.isLand ? sample.elevationMeters : 0;
            if (prevElev !== null && elev - prevElev > 2) {
              uphillViolations.push(
                `${seed}:${river.id}[${k}] +${(elev - prevElev).toFixed(1)}m`,
              );
              break;
            }
            prevElev = elev;
          }

          const mouth = river.points[river.points.length - 1];
          const inLand = scene.landmasses.some((lm) => pointInPolygon(mouth, lm.points));
          const inLake = scene.lakes.some(
            (lk) => pointInPolygon(mouth, lk.points) || minDistToRingEdges(mouth, lk.points) <= 2,
          );
          if (!inLand && !inLake) {
            let minCoastDist = Infinity;
            for (const lm of scene.landmasses) {
              const d = minDistToRingEdges(mouth, lm.points);
              if (d < minCoastDist) minCoastDist = d;
            }
            if (minCoastDist > 0.5) {
              seaOverhangMouths.push(`${seed}:${river.id} overhang=${minCoastDist.toFixed(2)}u`);
            }
          }
        }

        // 1c: Inland lake hydrology — exorheic outflow <= 25u OR explicit endorheic_salt
        for (const rawLake of scene.lakes) {
          const lake = rawLake as SceneLakeWithHydrology;
          if (lake.hydrologyType === 'endorheic_salt') continue;
          const hasAnchoredOutflow = scene.rivers.some((r) => {
            if (r.points.length < 2) return false;
            const head = r.points[0];
            const mouth = r.points[r.points.length - 1];
            return (
              pointInPolygon(head, lake.points) ||
              minDistToRingEdges(head, lake.points) <= 25 ||
              (lake.outletRiverId !== undefined && lake.outletRiverId === r.id) ||
              pointInPolygon(mouth, lake.points) ||
              minDistToRingEdges(mouth, lake.points) <= 25
            );
          });
          if (!hasAnchoredOutflow) {
            orphanedLakes.push(`${seed}:${lake.id}`);
          }
        }
      }

      expect(totalRivers).toBeGreaterThanOrEqual(12);
      expect(totalLakes).toBeGreaterThanOrEqual(1);
      expect(uphillViolations).toEqual([]);
      expect(seaOverhangMouths).toEqual([]);
      expect(orphanedLakes).toEqual([]);

      // 1d: Strong terrain:modify (raise) across an existing river re-routes it away from > 3500m snow peak
      let brushDoc = generateDocument('wave3-hydro-brush-01', {
        template: 'single-continent',
        cellCount: 2000,
        realmCount: 4,
        moisture: 0.65,
      });
      const beforeScene = buildRenderScene(brushDoc);
      const targetRiver = [...beforeScene.rivers].sort((a, b) => b.points.length - a.points.length)[0];
      expect(targetRiver).toBeDefined();
      const midPt = targetRiver.points[Math.floor(targetRiver.points.length * 0.5)];

      const mutRes = applyMutation(brushDoc, {
        type: 'terrain:modify',
        mode: 'raise',
        center: midPt,
        radius: 65,
        delta: 0.9,
        falloff: 'flat',
      });
      brushDoc = mutRes.document;
      const afterScene = mutRes.scene;
      const raisedSample = sampleTerrainAtPoint(afterScene, midPt[0], midPt[1]);
      expect(raisedSample?.isLand).toBe(true);
      expect(raisedSample?.elevationMeters ?? 0).toBeGreaterThan(3500);

      const postBrushViolations: string[] = [];
      for (const river of afterScene.rivers) {
        let prevElev: number | null = null;
        let sawLowUpstream = false;
        for (let k = 0; k < river.points.length; k += 1) {
          const pt = river.points[k];
          const s = sampleTerrainAtPoint(afterScene, pt[0], pt[1]);
          const e = s && s.isLand ? s.elevationMeters : 0;
          if (prevElev !== null && e - prevElev > 2) {
            postBrushViolations.push(`${river.id}[${k}] uphill +${(e - prevElev).toFixed(1)}m`);
          }
          if (e < 3000) sawLowUpstream = true;
          if (sawLowUpstream && e > 3500 && dist(pt, midPt) <= 45) {
            postBrushViolations.push(`${river.id}[${k}] crosses raised ${e.toFixed(0)}m peak`);
          }
          prevElev = e;
        }
      }
      expect(postBrushViolations).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  /* ------------------------------------------------------------------------ */
  /* 2. [WORLD-P1-2] Delaunay Contours (0 Stacking) & 100% Downhill Hachures  */
  /* ------------------------------------------------------------------------ */
  it(
    '[WORLD-P1-2] emits non-stacking Delaunay-interpolated contours and 100% strictly downhill peak hachures',
    () => {
      interface ContourSeg {
        mx: number;
        my: number;
        angle: number;
      }

      const seeds = [
        'wave3-contour-01',
        'wave3-contour-02',
        'wave3-contour-03',
        'wave3-contour-04',
        'wave3-contour-05',
        'wave3-contour-06',
      ];

      let totalHachures = 0;
      const stackedLevelRuns: string[] = [];
      const invertedHachures: string[] = [];

      for (const seed of seeds) {
        const doc = generateDocument(seed, {
          template: 'single-continent',
          cellCount: 2000,
          roughness: 0.72,
          realmCount: 4,
        });
        const scene = buildRenderScene(doc);
        const levels = scene.elevationContours ?? [];
        expect(levels.length).toBeGreaterThanOrEqual(4);

        // Extract per-level segment midpoints & orientation mod PI
        const segsByLevel: ContourSeg[][] = levels.map((lv) => {
          const out: ContourSeg[] = [];
          for (const poly of lv.polylines) {
            for (let i = 0; i < poly.length - 1; i += 1) {
              const a = poly[i];
              const b = poly[i + 1];
              if (dist(a, b) < 0.2) continue;
              let ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
              if (ang < 0) ang += Math.PI;
              if (ang >= Math.PI) ang -= Math.PI;
              out.push({
                mx: (a[0] + b[0]) * 0.5,
                my: (a[1] + b[1]) * 0.5,
                angle: ang,
              });
            }
          }
          return out;
        });

        // Detect coincident overlapping runs (>= 2 consecutive segments < 0.15u & parallel < 5°)
        for (let a = 0; a < segsByLevel.length; a += 1) {
          for (let b = a + 1; b < segsByLevel.length; b += 1) {
            let consecutive = 0;
            for (const sa of segsByLevel[a]) {
              let matched = false;
              for (const sb of segsByLevel[b]) {
                if (Math.hypot(sa.mx - sb.mx, sa.my - sb.my) < 0.15) {
                  let diff = Math.abs(sa.angle - sb.angle);
                  if (diff > Math.PI * 0.5) diff = Math.PI - diff;
                  if ((diff * 180) / Math.PI < 5) {
                    matched = true;
                    break;
                  }
                }
              }
              if (matched) {
                consecutive += 1;
                if (consecutive === 2) {
                  stackedLevelRuns.push(
                    `${seed}:${levels[a].elevationMeters}m×${levels[b].elevationMeters}m`,
                  );
                }
              } else {
                consecutive = 0;
              }
            }
          }
        }

        // Verify 100% of downhillHachures point strictly toward lower elevation
        for (const lv of levels) {
          for (const h of lv.downhillHachures ?? []) {
            totalHachures += 1;
            const dx = Math.cos(h.downhillAngle);
            const dy = Math.sin(h.downhillAngle);
            let verifiedDownhill = false;
            for (const step of [10, 16]) {
              const pPlus: Vec2 = [
                Math.max(1, Math.min(scene.width - 1, h.position[0] + dx * step)),
                Math.max(1, Math.min(scene.height - 1, h.position[1] + dy * step)),
              ];
              const pMinus: Vec2 = [
                Math.max(1, Math.min(scene.width - 1, h.position[0] - dx * step)),
                Math.max(1, Math.min(scene.height - 1, h.position[1] - dy * step)),
              ];
              const sPlus = sampleTerrainAtPoint(scene, pPlus[0], pPlus[1]);
              const sMinus = sampleTerrainAtPoint(scene, pMinus[0], pMinus[1]);
              const ePlus = sPlus && sPlus.isLand ? sPlus.elevationMeters : 0;
              const eMinus = sMinus && sMinus.isLand ? sMinus.elevationMeters : 0;
              if (ePlus > eMinus) {
                verifiedDownhill = false;
                break;
              }
              if (ePlus < eMinus) {
                verifiedDownhill = true;
                break;
              }
            }
            if (!verifiedDownhill) {
              invertedHachures.push(
                `${seed}:${lv.elevationMeters}m@(${h.position[0].toFixed(1)},${h.position[1].toFixed(1)})`,
              );
            }
          }
        }
      }

      expect(totalHachures).toBeGreaterThan(20);
      expect(stackedLevelRuns).toEqual([]);
      expect(invertedHachures).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  /* ------------------------------------------------------------------------ */
  /* 3. [WORLD-P1-3 & WORLD-P3-1] Relief Stamps Clipping & 'volcano' Render   */
  /* ------------------------------------------------------------------------ */
  it(
    '[WORLD-P1-3 & WORLD-P3-1] clips relief stamps strictly to land/off-river and renders volcano stamps in Canvas + SVG',
    () => {
      const seeds = [
        'wave3-stamp-01',
        'wave3-stamp-02',
        'wave3-stamp-03',
        'wave3-stamp-04',
        'wave3-stamp-05',
        'wave3-stamp-06',
      ];
      const oceanCenterViolations: string[] = [];
      const coastSpillViolations: string[] = [];
      const riverCenterViolations: string[] = [];

      for (const seed of seeds) {
        const doc = generateDocument(seed, {
          template: 'single-continent',
          cellCount: 2000,
          roughness: 0.72,
          moisture: 0.6,
          realmCount: 5,
        });
        const scene = buildRenderScene(doc);
        const layout = buildReliefStampLayout(scene);
        expect(layout.stamps.length).toBeGreaterThan(20);

        for (const item of layout.stamps) {
          const [px, py] = item.position;
          const centerSample = sampleTerrainAtPoint(scene, px, py);
          if (!centerSample || !centerSample.isLand) {
            oceanCenterViolations.push(`${seed}:${item.id}`);
            continue;
          }

          // All stamp base corners must remain strictly on land (zero coastline overhang)
          const isLandform =
            item.kind === 'alpine_peak' ||
            item.kind === 'mountain_ridge' ||
            item.kind === 'hill' ||
            (item.kind as string) === 'volcano';
          const halfBaseW = (isLandform ? 7.5 : 5.5) * item.scale;
          const baseY = py + 2.5 * item.scale;
          const leftCorner = sampleTerrainAtPoint(scene, px - halfBaseW, baseY);
          const rightCorner = sampleTerrainAtPoint(scene, px + halfBaseW, baseY);
          if (!leftCorner?.isLand || !rightCorner?.isLand) {
            coastSpillViolations.push(`${seed}:${item.id}@(${px.toFixed(1)},${py.toFixed(1)})`);
          }

          // Opaque relief stamps must not sit directly centered on major river centerlines
          const isOpaqueRelief = item.kind !== 'wetland_reeds';
          if (isOpaqueRelief) {
            for (const river of scene.rivers) {
              if (river.flow < 10 || river.points.length < 2) continue;
              for (let k = 0; k < river.points.length - 1; k += 1) {
                const segW = river.widths[k] ?? 1.8;
                const d = pointToSegmentDistance(item.position, river.points[k], river.points[k + 1]);
                if (d < Math.max(3.2, segW * 1.15)) {
                  riverCenterViolations.push(`${seed}:${item.id} on ${river.id} (d=${d.toFixed(2)})`);
                  break;
                }
              }
            }
          }
        }
      }

      expect(oceanCenterViolations).toEqual([]);
      expect(coastSpillViolations).toEqual([]);
      expect(riverCenterViolations).toEqual([]);

      // Volcanic peak: sculpt a high inland caldera/peak on a rough world so volcanic cells exist
      let volcDoc = generateDocument('wave3-volcano-peak-01', {
        template: 'single-continent',
        cellCount: 2200,
        roughness: 0.88,
        realmCount: 4,
      });
      let volcScene = buildRenderScene(volcDoc);
      const centerLand = volcScene.cells.find((c) => c.isLand && c.center[0] > 500 && c.center[0] < 1100 && c.center[1] > 300 && c.center[1] < 700);
      if (centerLand) {
        const raised = applyMutation(volcDoc, {
          type: 'terrain:modify',
          mode: 'set_elevation',
          center: centerLand.center,
          radius: 130,
          elevation: 0.99,
          falloff: 'flat',
        });
        volcDoc = raised.document;
        volcScene = raised.scene;
      }
      expect(volcScene.featureSymbols.some((f) => f.kind === 'volcano')).toBe(true);

      const volcLayout = buildReliefStampLayout(volcScene);
      const volcanoStamps = volcLayout.stamps.filter((s) => (s.kind as string) === 'volcano');
      expect(volcanoStamps.length).toBeGreaterThan(0);

      // Verify Canvas 2D rendering of 'volcano' stamps
      const theme = getThemeTokens('parchment-fantasy');
      const spy = createRecordingCanvasSpy();
      drawReliefStampsCanvas(spy.ctx, { stamps: volcanoStamps }, theme, {
        viewportScale: 1.5,
      });
      expect(spy.getFillOps()).toBeGreaterThan(0);
      expect(spy.getStrokeOps()).toBeGreaterThan(0);

      // Verify SVG rendering via buildReliefStampsSvg AND full exportToSvg
      const volcanoOnlySvg = buildReliefStampsSvg({ stamps: volcanoStamps }, theme);
      expect(volcanoOnlySvg).toContain('<path');
      const fullSvg = exportToSvg(volcScene, volcDoc, theme, {
        layers: { ...createDefaultLayerVisibility(), reliefStamps: true },
      });
      expect(fullSvg).toContain('layer-relief-stamps');
    },
    TEST_TIMEOUT,
  );

  /* ------------------------------------------------------------------------ */
  /* 4. [WORLD-P2-1/2/3] Provinces, Exclave Cleanup & Organic Continents      */
  /* ------------------------------------------------------------------------ */
  it(
    '[WORLD-P2-1 & WORLD-P2-2 & WORLD-P2-3] generates procedural provinces, eliminates 2–5 cell cross-sea exclaves & diversifies single-continent shapes',
    () => {
      const singleSeeds = [
        'wave3-div-01',
        'wave3-div-02',
        'wave3-div-03',
        'wave3-div-04',
        'wave3-div-05',
        'wave3-div-06',
      ];

      const gx = 40;
      const gy = 25;
      const landMasks: Uint8Array[] = [];
      const centroids: Vec2[] = [];
      const aspects: number[] = [];
      const worldsWithoutProvinces: string[] = [];
      const microExclaves: string[] = [];

      const inspectRealmExclaves = (label: string, scene: RenderScene): void => {
        for (const realm of scene.realms) {
          const cellSet = new Set<number>(realm.cellIds);
          const visited = new Set<number>();
          const comps: number[][] = [];
          for (const cid of realm.cellIds) {
            if (visited.has(cid)) continue;
            const comp: number[] = [];
            const stack: number[] = [cid];
            visited.add(cid);
            while (stack.length > 0) {
              const u = stack.pop()!;
              comp.push(u);
              for (const nb of scene.mesh.cellNeighbors[u]) {
                if (cellSet.has(nb) && !visited.has(nb)) {
                  visited.add(nb);
                  stack.push(nb);
                }
              }
            }
            comps.push(comp);
          }
          comps.sort((a, b) => b.length - a.length);
          for (let k = 1; k < comps.length; k += 1) {
            if (comps[k].length >= 2 && comps[k].length <= 5) {
              microExclaves.push(`${label}:${realm.id}(${comps[k].length} cells)`);
            }
          }
        }
      };

      for (const seed of singleSeeds) {
        const doc = generateDocument(seed, {
          template: 'single-continent',
          cellCount: 2400,
          realmCount: 6,
        });
        const scene = buildRenderScene(doc);

        if ((doc.layers.provinces?.length ?? 0) === 0) {
          worldsWithoutProvinces.push(seed);
        }
        inspectRealmExclaves(seed, scene);

        // Coarse landmass silhouette mask for shape-diversity IoU check
        const mask = new Uint8Array(gx * gy);
        for (let y = 0; y < gy; y += 1) {
          for (let x = 0; x < gx; x += 1) {
            const wx = ((x + 0.5) / gx) * scene.width;
            const wy = ((y + 0.5) / gy) * scene.height;
            if (scene.landmasses.some((lm) => pointInPolygon([wx, wy], lm.points))) {
              mask[y * gx + x] = 1;
            }
          }
        }
        landMasks.push(mask);
        const mainLm = [...scene.landmasses].sort((a, b) => b.area - a.area)[0];
        if (mainLm) {
          centroids.push(polygonCentroid(mainLm.points));
          aspects.push(
            (mainLm.bbox[2] - mainLm.bbox[0]) / Math.max(1, mainLm.bbox[3] - mainLm.bbox[1]),
          );
        }
      }

      // Also check shattered/archipelago seeds where cross-sea micro-exclaves frequently spawn
      for (const [tpl, seed] of [
        ['shattered', 'ex-shattered-0'],
        ['shattered', 'ex-shattered-1'],
      ] as const) {
        const doc = generateDocument(seed, { template: tpl, cellCount: 3200, realmCount: 7 });
        const scene = buildRenderScene(doc);
        inspectRealmExclaves(seed, scene);
      }

      // Compute pairwise landmass IoU and centroid dispersion across the 6 single-continent seeds
      let iouSum = 0;
      let pairCount = 0;
      for (let i = 0; i < landMasks.length; i += 1) {
        for (let j = i + 1; j < landMasks.length; j += 1) {
          let inter = 0;
          let union = 0;
          for (let k = 0; k < gx * gy; k += 1) {
            if (landMasks[i][k] && landMasks[j][k]) inter += 1;
            if (landMasks[i][k] || landMasks[j][k]) union += 1;
          }
          iouSum += union > 0 ? inter / union : 0;
          pairCount += 1;
        }
      }
      const meanPairwiseIoU = pairCount > 0 ? iouSum / pairCount : 1;
      const meanCx = mean(centroids.map((c) => c[0]));
      const meanCy = mean(centroids.map((c) => c[1]));
      const centroidStd = Math.sqrt(
        mean(centroids.map((c) => (c[0] - meanCx) ** 2 + (c[1] - meanCy) ** 2)),
      );
      const aspectSpan = Math.max(...aspects) - Math.min(...aspects);

      expect(worldsWithoutProvinces).toEqual([]);
      expect(microExclaves).toEqual([]);
      expect(aspectSpan).toBeGreaterThan(0.15);
      // Must break the rigid central 4-lobe mold (HEAD baseline: meanIoU ~0.624, centroidStd ~67.6)
      expect(meanPairwiseIoU < 0.56 || centroidStd > 95).toBe(true);
    },
    TEST_TIMEOUT,
  );

  /* ------------------------------------------------------------------------ */
  /* 5. [FIT-P1-1] Localized-Window Polygon Boolean & Watertight Border       */
  /* ------------------------------------------------------------------------ */
  it(
    '[FIT-P1-1] preserves untouched far-coast fjord vertices with 0 drift across 30 local edits and keeps shared borders watertight (< 0.5 sq.u)',
    () => {
      // Build a continent polygon with a detailed 48-vertex jagged west fjord coastline (x in [100, 300])
      // and a clean east coast (x in [700, 900]).
      const continentOuter: Vec2[] = [];
      // North coast west-to-east
      continentOuter.push([260, 140], [520, 140], [820, 140]);
      // East coast north-to-south (x in [800, 860])
      for (let i = 1; i <= 10; i += 1) {
        const y = 140 + (i / 11) * 720;
        const x = 820 + (i % 2 === 0 ? 22 : -18);
        continentOuter.push([x, y]);
      }
      // South coast east-to-west
      continentOuter.push([820, 860], [520, 860], [260, 860]);
      // Jagged 48-vertex west fjord coastline south-to-north (x in [105, 295])
      const fjordSteps = 48;
      for (let i = 1; i <= fjordSteps; i += 1) {
        const y = 860 - (i / (fjordSteps + 1)) * 720;
        const fjordWave =
          i % 4 === 0 ? -95 : i % 4 === 1 ? 58 : i % 4 === 2 ? -64 : 42;
        const x = 205 + fjordWave + Math.sin(i * 1.7) * 14;
        continentOuter.push([Math.round(x * 100) / 100, Math.round(y * 100) / 100]);
      }
      continentOuter.push([continentOuter[0][0], continentOuter[0][1]]);

      // Ensure CW winding before starting
      if (signedRingArea(continentOuter) < 0) {
        continentOuter.reverse();
      }

      const extractUntouchedWest = (ring: readonly Vec2[]): Vec2[] =>
        openRing(ring)
          .filter((p) => p[0] < 500)
          .sort((a, b) => a[1] - b[1] || a[0] - b[0]);

      const origWest = extractUntouchedWest(continentOuter);
      expect(origWest.length).toBeGreaterThanOrEqual(40);

      let working: Vec2[][][] = [[continentOuter]];

      // 30 consecutive local edits strictly on the east coast (x in [760, 940], > 260u away from west)
      for (let step = 0; step < 30; step += 1) {
        const cy = 220 + ((step * 53) % 560);
        const h = 36;
        if (step % 2 === 0) {
          // East peninsula union
          const patch: Vec2[] = [
            [790, cy - h],
            [910 + (step % 5) * 6, cy - h * 0.6],
            [925 + (step % 3) * 5, cy + h * 0.6],
            [790, cy + h],
            [790, cy - h],
          ];
          working = mergeRealmPolygons(working, [patch]);
        } else {
          // East bay subtraction
          const bay: Vec2[] = [
            [770 + (step % 4) * 5, cy - h * 0.55],
            [940, cy - h * 0.55],
            [940, cy + h * 0.55],
            [770 + (step % 4) * 5, cy + h * 0.55],
            [770 + (step % 4) * 5, cy - h * 0.55],
          ];
          working = subtractRealmOverlap(working, [[bay]]);
        }
      }

      expect(working.length).toBeGreaterThan(0);
      const mainPoly = [...working].sort(
        (a, b) => polygonArea(b[0]) - polygonArea(a[0]),
      )[0];
      const finalWest = extractUntouchedWest(mainPoly[0]);

      expect(finalWest.length).toBe(origWest.length);
      let maxDrift = 0;
      for (let i = 0; i < Math.min(origWest.length, finalWest.length); i += 1) {
        const d = dist(origWest[i], finalWest[i]);
        if (d > maxDrift) maxDrift = d;
      }
      expect(maxDrift).toBeLessThanOrEqual(1e-6);

      // Watertight shared border: adjacent two-realm union + subtract must have < 0.5 sq.u seam gap + overlap
      const realmLeft: Vec2[][] = [
        [
          [200, 200],
          [500, 200],
          [500, 700],
          [200, 700],
          [200, 200],
        ],
      ];
      const realmRight: Vec2[][] = [
        [
          [500, 200],
          [800, 200],
          [800, 700],
          [500, 700],
          [500, 200],
        ],
      ];
      const borderExpansion: Vec2[][] = [
        [
          [460, 310],
          [575, 360],
          [555, 560],
          [460, 600],
          [460, 310],
        ],
      ];

      const mergedLeft = mergeRealmPolygons([realmLeft], borderExpansion);
      const carvedRight = subtractRealmOverlap([realmRight], mergedLeft);

      // Measure overlap + gap area over the shared bounding rectangle [200..800, 200..700]
      // using high-resolution sub-unit sampling along the active seam band [440..600, 290..620]
      const expectedTotalArea = (800 - 200) * (700 - 200); // 300,000 sq.u exact
      const actualSumArea =
        multiPolygonTotalArea(mergedLeft) + multiPolygonTotalArea(carvedRight);
      const areaDiscrepancy = Math.abs(actualSumArea - expectedTotalArea);

      // Also sample tightly around the shared border seam at 0.25u resolution (0.0625 sq.u/cell)
      // to catch simultaneous gap + overlap cancellation without coarse 1.0u boundary quantization noise.
      const seamEdges: Array<[Vec2, Vec2]> = [
        [[500, 200], [500, 700]],
        [[460, 310], [575, 360]],
        [[575, 360], [555, 560]],
        [[555, 560], [460, 600]],
        [[460, 600], [460, 310]],
      ];
      let seamDefectSqU = 0;
      const stepU = 0.25;
      const cellAreaU2 = stepU * stepU;
      for (let y = 201.125; y <= 698.875; y += stepU) {
        for (let x = 456.125; x <= 579.875; x += stepU) {
          const pt: Vec2 = [x, y];
          let nearSeam = false;
          for (let ei = 0; ei < seamEdges.length; ei += 1) {
            if (pointToSegmentDistance(pt, seamEdges[ei][0], seamEdges[ei][1]) <= 3.5) {
              nearSeam = true;
              break;
            }
          }
          if (!nearSeam) continue;
          const inL = mergedLeft.some((p) => pointInPolygon(pt, p[0]));
          const inR = carvedRight.some((p) => pointInPolygon(pt, p[0]));
          if ((inL && inR) || (!inL && !inR)) {
            seamDefectSqU += cellAreaU2;
          }
        }
      }

      expect(areaDiscrepancy).toBeLessThan(0.5);
      expect(seamDefectSqU).toBeLessThan(0.5);
    },
    TEST_TIMEOUT,
  );

  /* ------------------------------------------------------------------------ */
  /* 6. [FIT-P1-2] AI 2×2 / hd-chunks Merge, Concave Bay, Sub-Chunk & Roads   */
  /* ------------------------------------------------------------------------ */
  it(
    '[FIT-P1-2] enforces deterministic hd-chunks merge, concave bay refinement, sub-chunk coord mapping & cross-chunk road stitching',
    async () => {
      const worldBounds: BBox = [0, 0, 1600, 1000];
      const baseConfig: AiVisionProviderConfig = {
        provider: 'openai-compatible',
        baseUrl: 'https://mock-vision.example.test/v1',
        apiKey: 'mock-wave3-token-001',
        model: 'gpt-4o',
        concurrency: 2,
      };

      const makeBackdropDoc = (seed: string): MapDocumentV1 => {
        const doc = generateDocument(seed, {
          template: 'blank-ocean',
          cellCount: 400,
          realmCount: 0,
          settlementDensity: 0,
        });
        doc.view.themeId = 'tracing-overlay';
        doc.view.backdrop = {
          assetId: 'bd_wave3_test',
          hash: 'a'.repeat(64),
          mimeType: 'image/png',
          width: 7200,
          height: 4500,
          byteSize: 4_000_000,
          opacity: 1,
          brightness: 1,
          bounds: worldBounds,
        };
        return doc;
      };

      const dummyImg = {
        dataUrl: `data:image/png;base64,${TINY_PNG_B64}`,
        base64: TINY_PNG_B64,
        mimeType: 'image/png',
        byteLength: 1024,
      };

      // 6a & 6b: Deterministic forward-vs-reversed hd-chunks arrival + concave coastal bay refinement
      const macroPayload: AiMapExtractPayload = {
        realms: [
          {
            name: '青澜帝国',
            type: 'empire',
            color: '#4A7C9B',
            // Coarse macro rectangle swallowing the coastal bay at (420, 220)
            polygon: [
              [120, 120],
              [1420, 120],
              [1420, 840],
              [120, 840],
            ],
          },
        ],
        settlements: [],
        routes: [],
      };

      // 4 overlapping HD chunks (`R1C1`, `R1C2`, `R2C1`, `R2C2`):
      // R1C1 carves a deep concave bay around (420, 220); R1C2 overlaps border with adjacent realm 苍岚王国
      const chunkPayloadsByLabel: Record<string, AiMapExtractPayload> = {
        R1C1: {
          realms: [
            {
              name: '青澜帝国',
              type: 'empire',
              // Detailed concave U-shaped bay carving out [320..520, 120..300] so (420, 220) is open sea!
              polygon: [
                [120, 120],
                [310, 120],
                [325, 310],
                [515, 310],
                [530, 120],
                [840, 120],
                [840, 520],
                [120, 520],
              ],
            },
          ],
          settlements: [{ name: '西境城', kind: 'city', position: [240, 480], realmName: '青澜帝国' }],
          routes: [
            {
              name: '东西驿道',
              kind: 'road',
              fromName: '西境城',
              waypoints: [
                [240, 480],
                [520, 485],
                [810, 490],
              ],
            },
          ],
        },
        R1C2: {
          realms: [
            {
              name: '苍岚王国',
              type: 'kingdom',
              color: '#C85A53',
              // Intentionally overlaps R1C1's 青澜帝国 across the chunk seam x in [760..840]
              // so nondeterministic concurrent arrival order causes massive area drift!
              polygon: [
                [760, 120],
                [1420, 120],
                [1420, 520],
                [760, 520],
              ],
            },
          ],
          settlements: [{ name: '东关镇', kind: 'town', position: [1340, 490], realmName: '苍岚王国' }],
          routes: [
            {
              name: '东西驿道',
              kind: 'road',
              toName: '东关镇',
              waypoints: [
                [795, 490],
                [1070, 494],
                [1340, 490],
              ],
            },
          ],
        },
        R2C1: {
          realms: [
            {
              name: '青澜帝国',
              type: 'empire',
              polygon: [
                [120, 470],
                [840, 470],
                [840, 840],
                [120, 840],
              ],
            },
          ],
          settlements: [],
          routes: [],
        },
        R2C2: {
          realms: [
            {
              name: '苍岚王国',
              type: 'kingdom',
              color: '#C85A53',
              polygon: [
                [760, 470],
                [1420, 470],
                [1420, 840],
                [760, 840],
              ],
            },
          ],
          settlements: [],
          routes: [],
        },
      };

      const runDeterministicPipeline = async (
        chunkDelaysMs: Record<string, number>,
      ): Promise<{ doc: MapDocumentV1; scene: RenderScene }> => {
        let doc = makeBackdropDoc('wave3-fit-hd');
        let scene = buildRenderScene(doc);
        const stepBoundsByIndex = new Map<number, BBox>();

        const imageRenderer = async (req: AiStepImageRenderRequest) => {
          stepBoundsByIndex.set(req.stepIndex, req.worldBounds);
          return dummyImg;
        };

        const fetchImpl: typeof fetch = async (_url, init) => {
          const bodyStr = String(init?.body ?? '');
          const matchedKey = Object.keys(chunkPayloadsByLabel).find((k) =>
            bodyStr.includes(k),
          );
          if (!matchedKey) {
            return makeOpenAiOkResponse(JSON.stringify(macroPayload));
          }
          await delayMs(chunkDelaysMs[matchedKey] ?? 1);
          return makeOpenAiOkResponse(JSON.stringify(chunkPayloadsByLabel[matchedKey]));
        };

        await runAutoAiMapExtraction({
          config: baseConfig,
          mode: 'hd-chunks',
          sourceImage: {} as CanvasImageSource,
          sourceWidth: 7200,
          sourceHeight: 4500,
          worldBounds,
          enableRoadPass: false,
          imageRenderer,
          fetchImpl,
          onChunkResult: (rawResult) => {
            const result = rawResult as AiChunkResultWithBounds;
            const mergeOpts: AiExtractMergeOptionsWithWave3 = {
              chunkBounds:
                result.chunkBounds ??
                result.worldBounds ??
                stepBoundsByIndex.get(result.stepIndex),
              isMacro: result.isMacro,
            };
            const plan = planAiExtractMergeMutations(doc, scene, result.payload, mergeOpts);
            if (plan.mutation.mutations.length > 0) {
              const applied = applyMutation(doc, plan.mutation, { recordLog: false });
              doc = applied.document;
              scene = applied.scene;
            }
          },
        });

        return { doc, scene };
      };

      const forwardRun = await runDeterministicPipeline({
        R1C1: 4,
        R1C2: 26,
        R2C1: 8,
        R2C2: 30,
      });
      const reversedRun = await runDeterministicPipeline({
        R1C1: 30,
        R1C2: 4,
        R2C1: 26,
        R2C2: 8,
      });

      const getRealmAreaMap = (scene: RenderScene): Record<string, number> => {
        const out: Record<string, number> = {};
        for (const r of scene.realms) {
          out[r.name] = Math.round(multiPolygonTotalArea(r.polygons) * 100) / 100;
        }
        return out;
      };

      const forwardAreas = getRealmAreaMap(forwardRun.scene);
      const reversedAreas = getRealmAreaMap(reversedRun.scene);
      expect(Object.keys(forwardAreas).sort()).toEqual(['苍岚王国', '青澜帝国']);
      for (const name of Object.keys(forwardAreas)) {
        expect(Math.abs((forwardAreas[name] ?? 0) - (reversedAreas[name] ?? 0))).toBe(0);
      }

      // 6b: Concave coastal bay at (420, 220) MUST NOT be swallowed by Step 0 macro polygon
      const empireRealm = forwardRun.scene.realms.find((r) => r.name === '青澜帝国');
      expect(empireRealm).toBeDefined();
      const bayPoint: Vec2 = [420, 220];
      const baySwallowed = empireRealm!.polygons.some((poly) =>
        pointInPolygon(bayPoint, poly[0]),
      );
      expect(baySwallowed).toBe(false);

      // 6d: Cross-chunk road split across R1C1 and R1C2 MUST stitch into 1 unified road
      expect(forwardRun.doc.layers.routes.length).toBe(1);
      const unifiedRoad = forwardRun.doc.layers.routes[0];
      const rStart = unifiedRoad.waypoints[0];
      const rEnd = unifiedRoad.waypoints[unifiedRoad.waypoints.length - 1];
      const spansWestToEast =
        (dist(rStart, [240, 480]) <= 24 && dist(rEnd, [1340, 490]) <= 24) ||
        (dist(rEnd, [240, 480]) <= 24 && dist(rStart, [1340, 490]) <= 24);
      expect(spansWestToEast).toBe(true);

      // 6c: 2×2 sub-chunk local coordinate mapping checks against the sub-chunk's bounding box
      let seSubBounds: BBox | null = null;
      const discoveredInSubChunk: Array<{ name: string; position: Vec2 }> = [];

      await runAutoAiMapExtraction({
        config: { ...baseConfig, concurrency: 1 },
        mode: 'hd-chunks',
        sourceImage: {} as CanvasImageSource,
        sourceWidth: 7200,
        sourceHeight: 4500,
        worldBounds,
        enableRoadPass: false,
        maxImageBytes: 100_000,
        imageRenderer: async (req) => {
          // Force R2C2 primary chunk to split into 2×2 native sub-chunks
          if (!req.isMacro && req.chunkLabel.includes('R2C2') && (req.splitDepth ?? 0) === 0) {
            return { ...dummyImg, byteLength: 200_000 };
          }
          if (req.chunkLabel.includes('R2C2') && (req.splitDepth ?? 0) === 1 && req.chunkLabel.includes('(4/4)')) {
            seSubBounds = req.worldBounds;
          }
          return { ...dummyImg, byteLength: 1024 };
        },
        fetchImpl: async (_url, init) => {
          const bodyStr = String(init?.body ?? '');
          if (bodyStr.includes('R2C2') && bodyStr.includes('(4/4)')) {
            // Valid sub-chunk-local coordinates [180, 110] relative to the SE sub-chunk origin
            return makeOpenAiOkResponse(
              JSON.stringify({
                realms: [],
                settlements: [{ name: '东南灯塔', kind: 'port', position: [180, 110] }],
                routes: [],
              }),
            );
          }
          return makeOpenAiOkResponse(
            JSON.stringify({ realms: [], settlements: [], routes: [] }),
          );
        },
        onChunkResult: (res) => {
          for (const stl of res.payload.settlements) {
            discoveredInSubChunk.push({ name: stl.name, position: stl.position });
          }
        },
      });

      expect(seSubBounds).not.toBeNull();
      const beacon = discoveredInSubChunk.find((s) => s.name === '东南灯塔');
      expect(beacon).toBeDefined();
      const [subMinX, subMinY, subMaxX, subMaxY] = seSubBounds!;
      expect(subMinX).toBeGreaterThanOrEqual(900);
      expect(subMinY).toBeGreaterThanOrEqual(600);
      // Must map inside SE sub-chunk world region — NEVER dropped raw into NW ocean [180, 110]
      expect(beacon!.position[0]).toBeGreaterThanOrEqual(subMinX);
      expect(beacon!.position[0]).toBeLessThanOrEqual(subMaxX);
      expect(beacon!.position[1]).toBeGreaterThanOrEqual(subMinY);
      expect(beacon!.position[1]).toBeLessThanOrEqual(subMaxY);
    },
    TEST_TIMEOUT,
  );

  /* ------------------------------------------------------------------------ */
  /* 7. [HOUSE-P1-2/3/4] Trapezoids, Parallel Ridges, Siheyuan Cap & Voids    */
  /* ------------------------------------------------------------------------ */
  it(
    '[HOUSE-P1-2 & HOUSE-P1-3 & HOUSE-P1-4] enforces trapezoidal curved frontage, parallel ridges, siheyuan cap, min edge & tightened voids',
    () => {
      // 7a & 7b & 7d: Organic presets — non-rectangular >= 8%, parallel ridges >= 70%, 0 edges < 2.5m
      for (const presetId of [
        'triple-ring-imperial-metropolis',
        'crescent-harbor-trade-port',
      ]) {
        const { layout, synthesized } = getPresetCityFixture(presetId);
        const mpu = layout.metersPerUnit ?? 5;
        const buildings = synthesized.buildings;
        expect(buildings.length).toBeGreaterThan(2000);

        const groundStreets = layout.streets.filter(
          (st) => !st.elevated && st.points.length >= 2,
        );

        let nonRectCount = 0;
        let parallelRidgeCount = 0;
        let streetFrontingChecked = 0;
        let tinyEdgeCount = 0;

        for (let bi = 0; bi < buildings.length; bi += 1) {
          const b = buildings[bi];
          const poly = openRing(b.polygon);
          const n = poly.length;
          if (n < 3) continue;

          let hasNon90Corner = false;
          for (let i = 0; i < n; i += 1) {
            const p0 = poly[i];
            const p1 = poly[(i + 1) % n];
            const p2 = poly[(i + 2) % n];
            const eLenM = dist(p0, p1) * mpu;
            if (eLenM < 2.5) tinyEdgeCount += 1;

            const v1x = p1[0] - p0[0];
            const v1y = p1[1] - p0[1];
            const v2x = p2[0] - p1[0];
            const v2y = p2[1] - p1[1];
            const l1 = Math.hypot(v1x, v1y);
            const l2 = Math.hypot(v2x, v2y);
            if (l1 > 1e-4 && l2 > 1e-4) {
              const cosAbs = Math.abs((v1x * v2x + v1y * v2y) / (l1 * l2));
              // Angle deviates > 7° from 90° -> genuine trapezoidal / wedge corner
              if (cosAbs > Math.cos((83 * Math.PI) / 180)) {
                hasNon90Corner = true;
              }
            }
          }

          if (n > 4 || hasNon90Corner) {
            nonRectCount += 1;
          }

          // Strided sample (every 12th building -> ~600–1200 houses, deterministic & fast)
          if (bi % 12 === 0 && b.ridgeAngle !== undefined && Number.isFinite(b.ridgeAngle)) {
            const c = polygonCentroid(poly);
            let bestDist = Infinity;
            let bestTangent = 0;
            for (let si = 0; si < groundStreets.length; si += 1) {
              const pts = groundStreets[si].points;
              for (let k = 0; k < pts.length - 1; k += 1) {
                const d = pointToSegmentDistance(c, pts[k], pts[k + 1]);
                if (d < bestDist) {
                  bestDist = d;
                  bestTangent = Math.atan2(
                    pts[k + 1][1] - pts[k][1],
                    pts[k + 1][0] - pts[k][0],
                  );
                }
              }
            }
            if (bestDist <= 14) {
              streetFrontingChecked += 1;
              let diff = Math.abs(b.ridgeAngle - bestTangent) % Math.PI;
              if (diff > Math.PI * 0.5) diff = Math.PI - diff;
              if ((diff * 180) / Math.PI <= 22) {
                parallelRidgeCount += 1;
              }
            }
          }
        }

        const nonRectRatio = nonRectCount / buildings.length;
        const parallelRatio =
          streetFrontingChecked > 0 ? parallelRidgeCount / streetFrontingChecked : 0;

        expect(nonRectRatio).toBeGreaterThanOrEqual(0.08);
        expect(streetFrontingChecked).toBeGreaterThan(200);
        expect(parallelRatio).toBeGreaterThanOrEqual(0.7);
        expect(tinyEdgeCount).toBe(0);
      }

      // 7c: eastern-imperial-grid-capital siheyuan cap — 0 ordinary houses > 950 m² or > 52 m
      const gridCity = getPresetCityFixture('eastern-imperial-grid-capital');
      const gridMpu = gridCity.layout.metersPerUnit ?? 5;
      let oversizedHouses = 0;
      for (const b of gridCity.synthesized.buildings) {
        if (b.kind !== 'residential' && b.kind !== 'commercial' && b.kind !== 'workshop') {
          continue;
        }
        const poly = openRing(b.polygon);
        const areaM2 = polygonArea(poly) * gridMpu * gridMpu;
        let maxEdgeM = 0;
        for (let i = 0; i < poly.length; i += 1) {
          const lenM = dist(poly[i], poly[(i + 1) % poly.length]) * gridMpu;
          if (lenM > maxEdgeM) maxEdgeM = lenM;
        }
        if (areaM2 > 950 || maxEdgeM > 52) {
          oversizedHouses += 1;
        }
      }
      expect(oversizedHouses).toBe(0);

      // 7e: Acute street-corner void reduction & inner-wall dead-band tightening on triple-ring
      const triple = getPresetCityFixture('triple-ring-imperial-metropolis');
      const tMpu = triple.layout.metersPerUnit ?? 5;
      const bCache = triple.synthesized.buildings.map((b) => ({
        c: polygonCentroid(b.polygon),
        poly: openRing(b.polygon),
      }));

      const acuteCornerClearancesM: number[] = [];
      for (const blk of triple.layout.blocks) {
        if (blk.kind === 'farm' || blk.kind === 'park' || blk.kind === 'plaza') continue;
        const open = openRing(blk.polygon);
        const n = open.length;
        if (n < 3) continue;
        const inside = bCache.filter((b) => pointInPolygon(b.c, open));
        if (inside.length === 0) continue;
        for (let i = 0; i < n; i += 1) {
          const prev = open[(i - 1 + n) % n];
          const cur = open[i];
          const next = open[(i + 1) % n];
          const v1x = prev[0] - cur[0];
          const v1y = prev[1] - cur[1];
          const v2x = next[0] - cur[0];
          const v2y = next[1] - cur[1];
          const l1 = Math.hypot(v1x, v1y);
          const l2 = Math.hypot(v2x, v2y);
          if (l1 < 1e-4 || l2 < 1e-4) continue;
          const deg =
            (Math.acos(Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)))) * 180) /
            Math.PI;
          if (deg < 75) {
            let minD = Infinity;
            for (const b of inside) {
              for (const p of b.poly) {
                const d = dist(p, cur);
                if (d < minD) minD = d;
              }
            }
            acuteCornerClearancesM.push(minD * tMpu);
          }
        }
      }

      const walls = triple.layout.walls ?? (triple.layout.wall ? [triple.layout.wall] : []);
      const innerWallDistsM: number[] = [];
      for (let wi = 1; wi < walls.length; wi += 1) {
        const ring = openRing(walls[wi].outerRing);
        for (let i = 0; i < ring.length; i += 3) {
          const pt = ring[i];
          let minD = Infinity;
          for (const b of bCache) {
            const d = dist(b.c, pt);
            if (d < minD) minD = d;
          }
          innerWallDistsM.push(minD * tMpu);
        }
      }

      // HEAD f6178f1 baseline: acute-corner median = 27.7m, inner-wall dead-band median = 51.0m
      expect(acuteCornerClearancesM.length).toBeGreaterThan(20);
      expect(median(acuteCornerClearancesM)).toBeLessThan(22.0);
      expect(innerWallDistsM.length).toBeGreaterThan(10);
      expect(median(innerWallDistsM)).toBeLessThan(40.0);
    },
    TEST_TIMEOUT,
  );

  /* ------------------------------------------------------------------------ */
  /* 8. [HOUSE-P2-1 & HOUSE-P2-2] Terrain/Arterial Zoning, Landmarks & 650%   */
  /* ------------------------------------------------------------------------ */
  it(
    '[HOUSE-P2-1 & HOUSE-P2-2] drives 6-zone allocation from micro-elevation & arterials, upgrades landmarks & enriches >= 600% LOD with 0 evenodd',
    () => {
      const sampleMicroElevationKnn = (
        pt: Vec2,
        levels: readonly StreetMicroContourLevel[],
      ): number => {
        const nearest: Array<{ d: number; elev: number }> = [];
        for (const lv of levels) {
          for (const pl of lv.polylines) {
            for (let i = 0; i < pl.length - 1; i += 1) {
              const d = pointToSegmentDistance(pt, pl[i], pl[i + 1]);
              if (nearest.length < 6) {
                nearest.push({ d, elev: lv.elevationMeters });
                if (nearest.length === 6) nearest.sort((a, b) => a.d - b.d);
              } else if (d < nearest[5].d) {
                nearest[5] = { d, elev: lv.elevationMeters };
                nearest.sort((a, b) => a.d - b.d);
              }
            }
          }
        }
        let wSum = 0;
        let vSum = 0;
        for (const item of nearest) {
          const w = 1 / (item.d + 2);
          wSum += w;
          vSum += w * item.elev;
        }
        return wSum > 0 ? vSum / wSum : 0;
      };

      const checkList: ReadonlyArray<[string, string]> = [
        ['triple-ring-imperial-metropolis', 'wave3-gate0-triple-ring-imperial-metropolis'],
        ['crescent-harbor-trade-port', 'wave3-gate0-crescent-harbor-trade-port'],
        ['crescent-harbor-trade-port', 'wave3-h2-crescent-harbor'],
      ];

      for (const [presetId, seed] of checkList) {
        const { layout } = getPresetCityFixture(presetId, seed);
        const microLevels = layout.microContours ?? [];
        expect(microLevels.length).toBeGreaterThan(0);

        const arterials = layout.streets.filter(
          (st) => st.kind === 'arterial' && st.points.length >= 2,
        );
        const bridges = (layout.waterFeatures ?? []).flatMap((wf) =>
          (wf.bridges ?? []).map((b) => b.position),
        );

        const nobleElevs: number[] = [];
        const slumElevs: number[] = [];
        const commArtDists: number[] = [];
        const resArtDists: number[] = [];

        for (const rawBlk of layout.blocks) {
          const blk = rawBlk as StreetBlockZoneWithElevation;
          if (!blk.zoneArchetype || blk.kind === 'farm' || blk.kind === 'park' || blk.kind === 'plaza') {
            continue;
          }
          const c = polygonCentroid(blk.polygon);
          const elev =
            typeof blk.microElevationMeters === 'number' &&
            Number.isFinite(blk.microElevationMeters)
              ? blk.microElevationMeters
              : sampleMicroElevationKnn(c, microLevels);

          if (blk.zoneArchetype === 'noble_wealthy' || blk.zoneArchetype === 'royal_civic') {
            nobleElevs.push(elev);
          } else if (blk.zoneArchetype === 'slum_tenement') {
            slumElevs.push(elev);
          }

          let minHubDist = Infinity;
          for (const st of arterials) {
            for (let k = 0; k < st.points.length - 1; k += 1) {
              const d = pointToSegmentDistance(c, st.points[k], st.points[k + 1]);
              if (d < minHubDist) minHubDist = d;
            }
          }
          for (const bp of bridges) {
            const d = dist(c, bp);
            if (d < minHubDist) minHubDist = d;
          }

          if (blk.zoneArchetype === 'commercial_bustling') {
            commArtDists.push(minHubDist);
          } else if (blk.zoneArchetype === 'residential_middle') {
            resArtDists.push(minHubDist);
          }
        }

        expect(nobleElevs.length).toBeGreaterThan(0);
        expect(slumElevs.length).toBeGreaterThan(0);
        expect(commArtDists.length).toBeGreaterThan(0);
        expect(resArtDists.length).toBeGreaterThan(0);

        // Zero inverted slum-on-hilltop: noble/royal strictly elevated above slum
        expect(mean(nobleElevs)).toBeGreaterThan(mean(slumElevs));
        // Commercial strictly hugs L1 arterials / river crossings closer than outer residential
        expect(mean(commArtDists)).toBeLessThan(mean(resArtDists));
      }

      // 8b: Composite/non-box landmarks OR tightened precinct buffer <= 12m
      const triple = getPresetCityFixture('triple-ring-imperial-metropolis');
      const landmarks = triple.layout.landmarks ?? [];
      expect(landmarks.length).toBeGreaterThan(0);

      const compositeLandmarks = landmarks.filter(
        (lm) => (lm.wings?.length ?? 0) > 0 || openRing(lm.footprint).length > 4,
      );

      const tMpu = triple.layout.metersPerUnit ?? 5;
      const bPolys = triple.synthesized.buildings.map((b) => openRing(b.polygon));
      const lmClearancesM: number[] = [];
      for (const lm of landmarks) {
        let minD = Infinity;
        for (const bp of bPolys) {
          for (const v of bp) {
            const d = minDistToRingEdges(v, lm.footprint);
            if (d < minD) minD = d;
          }
        }
        lmClearancesM.push(minD * tMpu);
      }
      expect(compositeLandmarks.length > 0 || median(lmClearancesM) <= 12).toBe(true);

      // 8c: >= 600% ultra-micro LOD (lodZoom = 6.5 vs 4.0) emits richer detail with 0 'evenodd'
      const theme = getThemeTokens('parchment-fantasy');
      const clipWindow: BBox = [650, 380, 950, 620];
      const spy40 = createRecordingCanvasSpy();
      renderStreetLayoutToContext(spy40.ctx, triple.layout, theme, {
        sceneWidth: 1600,
        sceneHeight: 1000,
        viewportScale: 4.0,
        clipBounds: clipWindow,
      });
      const spy65 = createRecordingCanvasSpy();
      renderStreetLayoutToContext(spy65.ctx, triple.layout, theme, {
        sceneWidth: 1600,
        sceneHeight: 1000,
        viewportScale: 6.5,
        clipBounds: clipWindow,
      });

      expect(spy65.getDrawOps()).toBeGreaterThan(spy40.getDrawOps());
      expect(spy40.getEvenOddCalls()).toBe(0);
      expect(spy65.getEvenOddCalls()).toBe(0);
    },
    TEST_TIMEOUT,
  );

  /* ------------------------------------------------------------------------ */
  /* 9. [ARCH-P1-4] Slim Offline Runtime < 250 KB & Pure Node SDK Import      */
  /* ------------------------------------------------------------------------ */
  it(
    '[ARCH-P1-4] keeps dist/world-map-runtime.mjs < 250 KB with zero React/Zod/engine bloat and pure Node import("./src/sdk.ts")',
    () => {
      const runtimeBundlePath = path.join(REPO_ROOT, 'dist', 'world-map-runtime.mjs');
      expect(fs.existsSync(runtimeBundlePath)).toBe(true);

      const bundleSize = fs.statSync(runtimeBundlePath).size;
      expect(bundleSize).toBeLessThan(256_000);

      const bundleSource = fs.readFileSync(runtimeBundlePath, 'utf8');
      expect(bundleSource).not.toContain('evenodd');
      expect(bundleSource).not.toContain('ZodError');
      expect(bundleSource).not.toContain('react-dom');
      expect(bundleSource).not.toMatch(/from\s*['"]react['"]/);
      expect(bundleSource).not.toContain('triple-ring-imperial-metropolis');
      expect(bundleSource).not.toContain('parseCityBlueprintPrompt');
      expect(bundleSource).not.toContain('generateSettlementStreetMap');

      // Pure Node.js headless import('./src/sdk.ts') without Vite CSS plugin MUST succeed
      const proc = spawnSync(
        process.platform === 'win32' ? 'npx.cmd tsx' : 'npx tsx',
        {
          cwd: REPO_ROOT,
          input:
            "import('./src/sdk.ts').then(m => console.log(typeof m.generateDocument, typeof m.mountWorldMap, typeof m.RuntimeMapRenderer));\n",
          encoding: 'utf8',
          shell: true,
          timeout: 12_000,
        },
      );
      expect(proc.status).toBe(0);
      expect(proc.stdout.trim()).toContain('function function function');
    },
    TEST_TIMEOUT,
  );

  /* ------------------------------------------------------------------------ */
  /* 10. [ARCH-P0-3] RuntimeMapRenderer Feature Parity (City + Overworld)     */
  /* ------------------------------------------------------------------------ */
  it(
    '[ARCH-P0-3] achieves full RuntimeMapRenderer parity for city 3-tier LOD, 24x zoom, zero waste-text leak, provinces, relief stamps, colored contours, Z layers & tile pyramid',
    () => {
      const env = stubMockDomEnvironment();

      // 10a: City 3-tier LOD, zero "无主荒原" leak & 24x zoom unlock
      const cityFixture = getPresetCityFixture('crescent-harbor-trade-port');
      const cityBaseMap = mapDocumentToBaseMap(cityFixture.doc, cityFixture.scene, {
        worldKey: 'city-main',
        originTick: 0,
      });
      const emptyCitySnap: WorldMapSnapshotAtTick = {
        tick: 0,
        clockTick: 0,
        mode: 'current',
        spoilers: true,
        factions: [],
        terrainMutations: [],
        territories: [],
        routes: [],
        pins: [],
      };
      const evaluatedCity = evaluateWorldAtTick([cityBaseMap], emptyCitySnap, {
        targetTick: 0,
        activeWorldKey: 'city-main',
        spoilers: true,
      });
      const cityMask = createDefaultWorldMapLayerMask();

      // Render identical full-map world framing [0, 0, 1600, 1000] at LOD 1 (0.8), LOD 2 (2.0), LOD 3 (4.5)
      const renderCityAtScale = (scale: number) => {
        const beforeCanvases = env.mockDoc.createdCanvases.length;
        const renderer = new RuntimeMapRenderer();
        const fgCanvas = env.mockDoc.createElement('canvas');
        renderer.render(fgCanvas as unknown as HTMLCanvasElement, {
          evaluated: evaluatedCity,
          viewport: {
            tx: 0,
            ty: 0,
            scale,
            viewportWidth: Math.round(1600 * scale),
            viewportHeight: Math.round(1000 * scale),
          },
          themeMode: 'light',
          stylePreset: 'parchment-fantasy',
          layerVisibility: cityMask,
          devicePixelRatio: 1,
        });
        let totalOps = 0;
        const allTexts: string[] = [];
        for (let i = beforeCanvases; i < env.mockDoc.createdCanvases.length; i += 1) {
          const spy = env.mockDoc.createdCanvases[i].spy;
          if (!spy) continue;
          totalOps += spy.getDrawOps();
          allTexts.push(...spy.drawnTexts);
        }
        renderer.dispose();
        return { totalOps, allTexts };
      };

      const lod1 = renderCityAtScale(0.8);
      const lod2 = renderCityAtScale(2.0);
      const lod3 = renderCityAtScale(4.5);

      expect(lod1.totalOps).toBeGreaterThan(0);
      expect(lod2.totalOps).toBeGreaterThan(0);
      expect(lod3.totalOps).toBeGreaterThan(lod1.totalOps * 1.5);
      expect(lod1.allTexts.some((t) => t.includes('无主荒原'))).toBe(false);
      expect(lod2.allTexts.some((t) => t.includes('无主荒原'))).toBe(false);
      expect(lod3.allTexts.some((t) => t.includes('无主荒原'))).toBe(false);

      // mountWorldMap must unlock 24x (2400%) zoom on city maps (NOT capped at 8x!)
      const ctrl = mountWorldMap(env.container as unknown as HTMLElement, {
        theme: 'light',
        baseMaps: [cityBaseMap],
        initialSnapshot: emptyCitySnap,
      });
      const mountedCanvas = env.container.findByClass('wm-canvas')!;
      for (let i = 0; i < 45; i += 1) {
        mountedCanvas.dispatch('wheel', { clientX: 480, clientY: 300, deltaY: -120 });
      }
      const maxZoomReached = Math.max(0, ...(mountedCanvas.spy?.observedScales ?? [0]));
      ctrl.destroy();
      expect(maxZoomReached).toBeGreaterThan(12);
      expect(maxZoomReached).toBeLessThanOrEqual(24.05);

      // 10b: Overworld parity — provinces, relief stamps (incl. volcano), colored contours + hachures,
      //      non-surface subterranean Z layer & backdrop tile pyramid
      let owDoc = generateDocument('wave3-rt-overworld-01', {
        template: 'single-continent',
        cellCount: 1600,
        roughness: 0.88,
        realmCount: 4,
      });
      // Sculpt a volcanic peak so overworld relief stamps include volcano alongside mountains/forests
      const owInitScene = buildRenderScene(owDoc);
      const owPeakCell = owInitScene.cells.find(
        (c) =>
          c.isLand &&
          c.center[0] > 520 &&
          c.center[0] < 1080 &&
          c.center[1] > 300 &&
          c.center[1] < 700,
      );
      if (owPeakCell) {
        owDoc = applyMutation(owDoc, {
          type: 'terrain:modify',
          mode: 'set_elevation',
          center: owPeakCell.center,
          radius: 110,
          elevation: 0.99,
          falloff: 'flat',
        }).document;
      }
      owDoc.view.layerVisibility = {
        ...createDefaultLayerVisibility(),
        provinces: true,
        contours: true,
        reliefStamps: true,
      };
      // Ensure at least one explicit province + volcanic peak + subterranean Z layer + tile pyramid exist
      const firstRealm = owDoc.layers.realms[0];
      if ((owDoc.layers.provinces?.length ?? 0) === 0 && firstRealm) {
        const provRes = applyMutation(owDoc, {
          type: 'province:create',
          province: {
            id: 'prov_rt_test_01',
            name: '北渊行省',
            realmId: firstRealm.id,
            color: '#a855f7',
            polygons: [
              [
                [
                  [620, 380],
                  [780, 380],
                  [780, 520],
                  [620, 520],
                  [620, 380],
                ],
              ],
            ],
            labelAnchor: [700, 450],
            source: 'manual',
          },
        });
        owDoc = provRes.document;
      }
      const subLayers = createDefaultWorldZLayers().map((z) =>
        z.id === 'subterranean'
          ? {
              ...z,
              enabled: true,
              annotations: [
                {
                  id: 'ann_sub_01',
                  kind: 'label' as const,
                  text: '地底裂隙厅',
                  position: [800, 500] as Vec2,
                },
              ],
            }
          : z,
      );
      owDoc.zLayers = subLayers;
      const owScene = buildRenderScene(owDoc);
      const owBaseMap = mapDocumentToBaseMap(owDoc, owScene, {
        worldKey: 'main',
        originTick: 0,
      });
      const owEval = evaluateWorldAtTick([owBaseMap], emptyCitySnap, {
        targetTick: 0,
        activeWorldKey: 'main',
        spoilers: true,
      });

      const owRenderer = new RuntimeMapRenderer();
      const beforeOw = env.mockDoc.createdCanvases.length;
      const owFg = env.mockDoc.createElement('canvas');
      expect(() =>
        owRenderer.render(owFg as unknown as HTMLCanvasElement, {
          evaluated: owEval,
          viewport: { tx: 0, ty: 0, scale: 1.2, viewportWidth: 960, viewportHeight: 600 },
          themeMode: 'light',
          stylePreset: 'parchment-fantasy',
          layerVisibility: createDefaultWorldMapLayerMask(),
          devicePixelRatio: 1,
        } as RuntimeRenderOptionsWithWave3),
      ).not.toThrow();

      // Verify colored elevation contours are actually painted into the runtime overworld render
      const expectedContourColors = new Set([
        resolveElevationContourColor(250, false).toLowerCase(),
        resolveElevationContourColor(600, false).toLowerCase(),
        resolveElevationContourColor(1200, false).toLowerCase(),
        resolveElevationContourColor(2000, false).toLowerCase(),
        resolveElevationContourColor(3500, false).toLowerCase(),
      ]);
      const paintedStrokeColors = new Set<string>();
      for (let i = beforeOw; i < env.mockDoc.createdCanvases.length; i += 1) {
        const spy = env.mockDoc.createdCanvases[i].spy;
        if (!spy) continue;
        for (const c of spy.strokeStyles) paintedStrokeColors.add(c);
      }
      const matchedColoredContours = Array.from(expectedContourColors).filter((c) =>
        paintedStrokeColors.has(c),
      );
      expect(matchedColoredContours.length).toBeGreaterThan(0);

      // Non-surface subterranean Z-layer render
      const subFg = env.mockDoc.createElement('canvas');
      const beforeSub = env.mockDoc.createdCanvases.length;
      expect(() =>
        owRenderer.render(subFg as unknown as HTMLCanvasElement, {
          evaluated: owEval,
          viewport: { tx: 0, ty: 0, scale: 1.0, viewportWidth: 960, viewportHeight: 600 },
          themeMode: 'light',
          stylePreset: 'parchment-fantasy',
          layerVisibility: createDefaultWorldMapLayerMask(),
          devicePixelRatio: 1,
          activeZLayerId: 'subterranean',
        } as RuntimeRenderOptionsWithWave3),
      ).not.toThrow();
      const subFills = new Set<string>();
      const subTexts: string[] = [];
      for (let i = beforeSub; i < env.mockDoc.createdCanvases.length; i += 1) {
        const spy = env.mockDoc.createdCanvases[i].spy;
        if (!spy) continue;
        for (const f of spy.fillStyles) subFills.add(f);
        subTexts.push(...spy.drawnTexts);
      }
      expect(
        subFills.has('#141219') ||
          subFills.has('#1b1822') ||
          subTexts.some((t) => t.includes('地底裂隙厅')),
      ).toBe(true);

      // Backdrop tile pyramid drawImage check
      const tileDoc = generateDocument('wave3-rt-tile-01', {
        template: 'blank-ocean',
        cellCount: 200,
        realmCount: 0,
        settlementDensity: 0,
      });
      tileDoc.view.themeId = 'tracing-overlay';
      tileDoc.view.backdrop = {
        assetId: 'bd_tile_rt',
        hash: 'b'.repeat(64),
        mimeType: 'image/webp',
        width: 512,
        height: 512,
        byteSize: 2048,
        opacity: 1,
        brightness: 1,
        bounds: [0, 0, 1600, 1000],
        tilePyramid: {
          tileSize: 512,
          maxZoomLevel: 0,
          levels: [
            {
              level: 0,
              width: 512,
              height: 512,
              cols: 1,
              rows: 1,
              tiles: { '0_0': 'tile_hash_0_0' },
            },
          ],
        },
      };
      const tileBaseMap = mapDocumentToBaseMap(tileDoc, buildRenderScene(tileDoc), {
        worldKey: 'tile-world',
        originTick: 0,
      });
      const tileEval = evaluateWorldAtTick([tileBaseMap], emptyCitySnap, {
        targetTick: 0,
        activeWorldKey: 'tile-world',
        spoilers: true,
      });
      const mockTileBitmap = { width: 512, height: 512, tag: 'mock-tile-0-0' };
      const tileFg = env.mockDoc.createElement('canvas');
      const beforeTile = env.mockDoc.createdCanvases.length;
      expect(() =>
        owRenderer.render(tileFg as unknown as HTMLCanvasElement, {
          evaluated: tileEval,
          viewport: { tx: 0, ty: 0, scale: 2.5, viewportWidth: 960, viewportHeight: 600 },
          themeMode: 'light',
          stylePreset: 'tracing-overlay',
          layerVisibility: createDefaultWorldMapLayerMask(),
          devicePixelRatio: 1,
          tileBitmaps: new Map<string, unknown>([['tile_hash_0_0', mockTileBitmap]]),
        } as RuntimeRenderOptionsWithWave3),
      ).not.toThrow();

      let tileWasDrawn = false;
      for (let i = beforeTile; i < env.mockDoc.createdCanvases.length; i += 1) {
        const spy = env.mockDoc.createdCanvases[i].spy;
        if (spy && spy.drawnImages.includes(mockTileBitmap)) {
          tileWasDrawn = true;
          break;
        }
      }
      owRenderer.dispose();
      expect(tileWasDrawn).toBe(true);
    },
    TEST_TIMEOUT,
  );

  /* ------------------------------------------------------------------------ */
  /* 11. [ROUTE-P1-5] Curved `air_lane` `progress` Arc-Length Slicing         */
  /* ------------------------------------------------------------------------ */
  it(
    '[ROUTE-P1-5] slices building air_lane routes along the true elevated parabola in both drawRoutes and RuntimeMapRenderer/evaluateWorldAtTick without plunging to ground',
    () => {
      const start: Vec2 = [200, 500];
      const end: Vec2 = [1200, 500];
      const fullGeom = buildAirLaneGeometry([start, end]);
      const fullApexY = Math.min(...fullGeom.airArc.map((p) => p[1]));
      const fullApexOffset = Math.abs(500 - fullApexY);
      expect(fullApexOffset).toBeGreaterThan(20);
      const minAloftOffset = 0.65 * fullApexOffset;

      // 11a: Studio `drawRoutes` with `status: 'building'` & `progress: 0.5`
      const routeWithProgress: RouteEntityWithProgress = {
        id: 'route_air_building_01',
        name: '星穹干线',
        kind: 'air_lane',
        status: 'building',
        progress: 0.5,
        waypoints: [start, end],
        source: 'manual',
      };
      const theme = getThemeTokens('parchment-fantasy');
      const spy = createRecordingCanvasSpy();
      drawRoutes(spy.ctx, [routeWithProgress], theme, {
        viewportScale: 1.0,
        disableLodFiltering: true,
      });

      // Find the built elevated arc stroke starting near (200, 500) and terminating near mid-flight x ≈ 700
      const midFlightBuiltStrokes = spy.strokedPaths.filter((sp) => {
        if (sp.points.length < 3) return false;
        const p0 = sp.points[0];
        const pLast = sp.points[sp.points.length - 1];
        return (
          dist(p0, start) <= 8 &&
          pLast[0] >= 640 &&
          pLast[0] <= 760
        );
      });
      expect(midFlightBuiltStrokes.length).toBeGreaterThan(0);
      const studioBuiltEnd =
        midFlightBuiltStrokes[0].points[midFlightBuiltStrokes[0].points.length - 1];
      expect(Math.abs(studioBuiltEnd[1] - 500)).toBeGreaterThanOrEqual(minAloftOffset);

      // 11b: Bridge `evaluateWorldAtTick` + `RuntimeMapRenderer` with identical 2-point air_lane
      const baseMap: BaseMapDocument = {
        schemaVersion: '1.0.0',
        mapId: 'map_air_slice_test',
        worldKey: 'main',
        title: '空航测试',
        originTick: 0,
        bounds: { width: 1600, height: 1000 },
        geometry: null,
        regions: [],
        places: [],
      };
      const snapshot: WorldMapSnapshotAtTick = {
        tick: 100,
        clockTick: 100,
        mode: 'current',
        spoilers: true,
        factions: [],
        terrainMutations: [],
        territories: [],
        routes: [
          {
            id: 'rt_delta_air_01',
            routeId: 'route::sky_express_01',
            tick: 50,
            worldKey: 'main',
            kind: 'air_lane',
            name: '星穹干线',
            waypoints: [
              { coord: [200, 500], worldKey: 'main' },
              { coord: [1200, 500], worldKey: 'main' },
            ],
            status: 'building',
            progress: 0.5,
          },
        ],
        pins: [],
      };

      const evaluated = evaluateWorldAtTick([baseMap], snapshot, {
        targetTick: 100,
        spoilers: true,
      });
      expect(evaluated.routes).toHaveLength(1);
      const resolvedAir = evaluated.routes[0];
      expect(resolvedAir.builtPolyline.length).toBeGreaterThanOrEqual(2);
      const evalBuiltEnd = resolvedAir.builtPolyline[resolvedAir.builtPolyline.length - 1];
      expect(evalBuiltEnd[0]).toBeGreaterThanOrEqual(640);
      expect(evalBuiltEnd[0]).toBeLessThanOrEqual(760);
      expect(Math.abs(evalBuiltEnd[1] - 500)).toBeGreaterThanOrEqual(minAloftOffset);

      // RuntimeMapRenderer must ALSO stroke the built half aloft without plunging back down to y = 500
      const env = stubMockDomEnvironment();
      const rtRenderer = new RuntimeMapRenderer();
      const rtCanvas = env.mockDoc.createElement('canvas');
      rtRenderer.render(rtCanvas as unknown as HTMLCanvasElement, {
        evaluated,
        viewport: { tx: 0, ty: 0, scale: 1.0, viewportWidth: 1600, viewportHeight: 1000 },
        themeMode: 'dark',
        layerVisibility: {
          ...createDefaultWorldMapLayerMask(),
          terrain: false,
          territories: false,
          decorations: false,
          labels: false,
          grid: false,
        },
        devicePixelRatio: 1,
      });
      rtRenderer.dispose();

      const rtMidStrokes = (rtCanvas.spy?.strokedPaths ?? []).filter((sp) => {
        if (sp.points.length < 3) return false;
        const p0 = sp.points[0];
        const pLast = sp.points[sp.points.length - 1];
        return dist(p0, start) <= 8 && pLast[0] >= 640 && pLast[0] <= 760;
      });
      expect(rtMidStrokes.length).toBeGreaterThan(0);
      const rtBuiltEnd = rtMidStrokes[0].points[rtMidStrokes[0].points.length - 1];
      expect(Math.abs(rtBuiltEnd[1] - 500)).toBeGreaterThanOrEqual(minAloftOffset);
    },
    TEST_TIMEOUT,
  );
});
