/**
 * World Map Studio — Phase 2 Targeted Hotfix Regression Tests
 *
 * Verifies:
 *  1. Full AVIF (`image/avif`) magic-header sniffing (ftyp + avif/avis/mif1 + ispe),
 *     backdrop ingestion, ZIP archive round-trip (`assets/<hash>.avif`), and schema validation.
 *  2. 14K-class (14594×8322) pyramid planning, single-decode preference (createImageBitmap
 *     called ONCE for the entire pyramid, closed on finish), and progressive `onPartialPyramid`
 *     callbacks emitted incrementally before 100% completion.
 *  3. Sharp tile level selection threshold (>= 1.0, never upscaling a lower level blurry) and
 *     graceful multi-level fallback during tile decode.
 *  4. Native aspect-ratio preservation (`computeAspectFitBounds` / `resolveBackdropBounds`) and
 *     dynamic max zoom scaling up to 16x for 14K imagery (`computeDynamicMaxZoom`).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MemoryBlobStore,
  computeAspectFitBounds,
  computeBlobHash,
  computeVisibleTiles,
  extensionFromMimeType,
  ingestBackdropImage,
  inspectImageBlobHeader,
  makeTileKey,
  mimeTypeFromExtension,
  packWorldMapZip,
  planTilePyramidLevels,
  unpackWorldMapZip,
} from '../../src/adapters';
import { createAtlasManifest, generateDocument } from '../../src/engine';
import {
  computeAspectFitBackdropBounds,
  computeDynamicMaxZoom,
  drawBackdropToContext,
  resolveBackdropBounds,
  selectVisibleBackdropTiles,
} from '../../src/renderer';
import { validateDocument, type ImageTilePyramidMeta } from '../../src/schema';

/** Builds a minimal valid ISO BMFF AVIF header (`ftyp` + optional `ispe` spatial extents box). */
function buildSyntheticAvifBytes(
  options: {
    majorBrand?: string;
    compatibleBrands?: string[];
    width?: number;
    height?: number;
  } = {},
): Uint8Array<ArrayBuffer> {
  const major = options.majorBrand ?? 'avif';
  const compat = options.compatibleBrands ?? ['mif1', 'miaf'];
  const ftypSize = 16 + compat.length * 4;
  const includeIspe =
    typeof options.width === 'number' &&
    options.width > 0 &&
    typeof options.height === 'number' &&
    options.height > 0;
  const ispeSize = includeIspe ? 20 : 0;
  const totalSize = ftypSize + ispeSize + 16;

  const buf = new ArrayBuffer(totalSize);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  const writeFourCC = (offset: number, code: string) => {
    for (let i = 0; i < 4; i += 1) {
      bytes[offset + i] = code.charCodeAt(i);
    }
  };

  view.setUint32(0, ftypSize, false);
  writeFourCC(4, 'ftyp');
  writeFourCC(8, major);
  view.setUint32(12, 0, false);
  compat.forEach((brand, idx) => {
    writeFourCC(16 + idx * 4, brand);
  });

  if (includeIspe) {
    const off = ftypSize;
    view.setUint32(off, 20, false);
    writeFourCC(off + 4, 'ispe');
    view.setUint32(off + 8, 0, false); // version + flags
    view.setUint32(off + 12, options.width!, false);
    view.setUint32(off + 16, options.height!, false);
  }

  return bytes;
}

describe('Phase 2 Hotfix ①: Full AVIF Support (Sniff, Ingest, Validate, ZIP Round-Trip)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sniffs ISO BMFF AVIF headers (avif/avis/mif1 + ispe) and preserves image/avif in ZIP & schema', async () => {
    const avif14kBytes = buildSyntheticAvifBytes({
      majorBrand: 'avif',
      compatibleBrands: ['mif1', 'miaf'],
      width: 14594,
      height: 8322,
    });
    const avifBlob = new Blob([avif14kBytes], { type: '' }); // Empty declared MIME -> must sniff

    const sniffed = await inspectImageBlobHeader(avifBlob);
    expect(sniffed).toEqual({
      mimeType: 'image/avif',
      width: 14594,
      height: 8322,
    });

    // Also sniff mif1 + avis variant without an ispe box (width/height = 0 -> defers to browser decode)
    const mif1NoIspeBytes = buildSyntheticAvifBytes({
      majorBrand: 'mif1',
      compatibleBrands: ['avis'],
    });
    const sniffedNoIspe = await inspectImageBlobHeader(new Blob([mif1NoIspeBytes]));
    expect(sniffedNoIspe).toEqual({
      mimeType: 'image/avif',
      width: 0,
      height: 0,
    });

    // ZIP MIME <-> ext mappings
    expect(extensionFromMimeType('image/avif')).toBe('avif');
    expect(mimeTypeFromExtension('avif')).toBe('image/avif');
    expect(mimeTypeFromExtension('.AVIF')).toBe('image/avif');

    // Schema validator allows safe data:image/avif;base64,... URLs
    const doc = generateDocument('hotfix-avif-doc', {
      template: 'single-continent',
      cellCount: 300,
    });
    doc.assets['avif_thumb'] = {
      id: 'avif_thumb',
      mimeType: 'image/avif',
      purpose: 'thumbnail',
      width: 64,
      height: 64,
      dataUrl: 'data:image/avif;base64,AAAAIGZ0eXBhdmlm',
    };
    const validation = validateDocument(doc);
    expect(validation.ok).toBe(true);

    // Full ingest + .worldmap.zip pack & unpack round-trip with AVIF
    const blobStore = new MemoryBlobStore();
    const ingest = await ingestBackdropImage(avifBlob, blobStore, {
      filename: 'world-14k.avif',
      sceneWidth: 1600,
      sceneHeight: 1000,
    });
    await ingest.tilingPromise;

    expect(ingest.assetRecord.mimeType).toBe('image/avif');
    expect(ingest.assetRecord.width).toBe(14594);
    expect(ingest.assetRecord.height).toBe(8322);
    expect(ingest.backdrop.bounds).toBeDefined();

    // Aspect ratio of fitted bounds must match 14594 / 8322 (not squashed to 16:10)
    const [bx0, by0, bx1, by1] = ingest.backdrop.bounds!;
    const fittedAspect = (bx1 - bx0) / (by1 - by0);
    expect(Math.abs(fittedAspect - 14594 / 8322)).toBeLessThan(0.005);

    doc.assets[ingest.assetRecord.id] = { ...ingest.assetRecord };
    delete doc.assets[ingest.assetRecord.id].dataUrl;
    doc.view.backdrop = { ...ingest.backdrop, previewUrl: undefined };

    const manifest = createAtlasManifest(doc, { atlasId: 'atlas_avif_rt' });
    const zipBlob = await packWorldMapZip({
      manifest,
      nodes: { [manifest.rootNodeId]: doc },
      assets: new Map([
        [
          ingest.assetRecord.hash!,
          { blob: avifBlob, mimeType: 'image/avif' },
        ],
      ]),
    });

    const unpacked = await unpackWorldMapZip(zipBlob);
    const restoredAvif = unpacked.assets.get(ingest.assetRecord.hash!);
    expect(restoredAvif).toBeDefined();
    expect(restoredAvif?.type).toBe('image/avif');
    expect(restoredAvif?.size).toBe(avifBlob.size);
    expect(await computeBlobHash(restoredAvif!)).toBe(ingest.assetRecord.hash);
  });
});

describe('Phase 2 Hotfix ②: Single-Decode Fast 14K Slicing & Progressive onPartialPyramid', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('plans 4 clean levels for 14594x8322 and decodes source ONCE while emitting progressive partial pyramids', async () => {
    const planned14k = planTilePyramidLevels(14594, 8322, 512);
    expect(planned14k).toHaveLength(4);
    expect(planned14k[0]).toMatchObject({ level: 0, width: 1825, height: 1041 });
    expect(planned14k[3]).toMatchObject({ level: 3, width: 14594, height: 8322, scale: 1 });

    // Mock browser createImageBitmap + OffscreenCanvas with a multi-level image (3200x1824 -> 2 levels)
    const closeSpy = vi.fn();
    const createImageBitmapSpy = vi.fn(async () => ({
      width: 3200,
      height: 1824,
      close: closeSpy,
    }));

    class MockOffscreenCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return {
          imageSmoothingEnabled: true,
          imageSmoothingQuality: 'high',
          clearRect: vi.fn(),
          drawImage: vi.fn(),
        };
      }
      async convertToBlob(opts?: { type?: string }) {
        return new Blob([new Uint8Array([1, 2, 3, this.width & 0xff, this.height & 0xff])], {
          type: opts?.type ?? 'image/webp',
        });
      }
    }

    vi.stubGlobal('createImageBitmap', createImageBitmapSpy);
    vi.stubGlobal('OffscreenCanvas', MockOffscreenCanvas);

    // AVIF without ispe box -> forces dimension detection via single decoded bitmap!
    const avifNoIspe = new Blob(
      [buildSyntheticAvifBytes({ majorBrand: 'avif', compatibleBrands: ['mif1'] })],
      { type: 'image/avif' },
    );
    const blobStore = new MemoryBlobStore();

    const partialEvents: Array<{
      completedLevel: number;
      isComplete: boolean;
      populatedTiles: number;
    }> = [];

    const result = await ingestBackdropImage(avifNoIspe, blobStore, {
      filename: 'mega-world.avif',
      sceneWidth: 1600,
      sceneHeight: 1000,
      onPartialPyramid: (meta, completedLevel, isComplete) => {
        const populatedTiles = meta.levels.reduce(
          (sum, lvl) => sum + Object.keys(lvl.tiles).length,
          0,
        );
        partialEvents.push({ completedLevel, isComplete, populatedTiles });
      },
      getPriorityViewport: () => ({
        visibleWorldBounds: [600, 350, 900, 550],
        scale: 3.5,
        dpr: 1,
      }),
    });

    const finalMeta = await result.tilingPromise;

    // 1. Source image MUST have been decoded ONLY ONCE across overview + all tiles!
    expect(createImageBitmapSpy).toHaveBeenCalledTimes(1);
    // 2. Decoded bitmap MUST be disposed via close() once slicing finishes!
    expect(closeSpy).toHaveBeenCalledTimes(1);
    // 3. Dimensions read from native bitmap decode
    expect(result.assetRecord.width).toBe(3200);
    expect(result.assetRecord.height).toBe(1824);
    // 4. Progressive partial pyramid callbacks fired incrementally BEFORE final 100% completion
    const nonFinalPartials = partialEvents.filter((e) => !e.isComplete);
    expect(nonFinalPartials.length).toBeGreaterThanOrEqual(2);
    // Priority burst at scale 3.5 should slice high-level tiles BEFORE full pyramid finishes
    expect(partialEvents[0].completedLevel).toBe(finalMeta.maxZoomLevel);
    expect(partialEvents[0].populatedTiles).toBeGreaterThan(0);
    expect(partialEvents[partialEvents.length - 1].isComplete).toBe(true);
    // All tiles across all levels populated at finish
    const expectedTotalTiles = finalMeta.levels.reduce(
      (sum, lvl) => sum + lvl.cols * lvl.rows,
      0,
    );
    const actualTotalTiles = finalMeta.levels.reduce(
      (sum, lvl) => sum + Object.keys(lvl.tiles).length,
      0,
    );
    expect(actualTotalTiles).toBe(expectedTotalTiles);
  });
});

describe('Phase 2 Hotfix ③: Sharp Level Selection (>=1.0), Fallback, Aspect Bounds & 16x Max Zoom', () => {
  it('promotes to higher pyramid level immediately when screen pixels exceed level width (>= 1.0 threshold)', () => {
    const planned = planTilePyramidLevels(8192, 5120, 512);
    const meta: ImageTilePyramidMeta = {
      tileSize: 512,
      maxZoomLevel: planned.length - 1,
      levels: planned.map((lvl) => {
        const tiles: Record<string, string> = {};
        for (let r = 0; r < lvl.rows; r += 1) {
          for (let c = 0; c < lvl.cols; c += 1) {
            tiles[makeTileKey(c, r)] = `h_${lvl.level}_${c}_${r}`;
          }
        }
        return {
          level: lvl.level,
          width: lvl.width,
          height: lvl.height,
          cols: lvl.cols,
          rows: lvl.rows,
          tiles,
        };
      }),
    };

    const bounds: [number, number, number, number] = [0, 0, 1600, 1000];
    // At scale = 1.35, dpr = 1 -> desiredPixelW = 2160 > 2048 (Level 0).
    // With old 0.88 threshold (2160 * 0.88 = 1900.8 <= 2048) it stayed blurry on Level 0!
    // With >= 1.0 threshold it MUST upgrade immediately to Level 1 (4096x2560).
    const rendererTiles = selectVisibleBackdropTiles(meta, bounds, [400, 250, 1000, 650], 1.35, 1);
    expect(rendererTiles.length).toBeGreaterThan(0);
    expect(rendererTiles.every((t) => t.level === 1)).toBe(true);

    const adapterTiles = computeVisibleTiles(meta, bounds, [400, 250, 1000, 650], 1.35, 1);
    expect(adapterTiles.length).toBeGreaterThan(0);
    expect(adapterTiles.every((t) => t.level === 1)).toBe(true);
  });

  it('draws ready lower-level tiles gracefully while higher-level tiles are still decoding', () => {
    const planned = planTilePyramidLevels(8192, 5120, 512);
    const meta: ImageTilePyramidMeta = {
      tileSize: 512,
      maxZoomLevel: planned.length - 1,
      levels: planned.map((lvl) => {
        const tiles: Record<string, string> = {};
        for (let r = 0; r < lvl.rows; r += 1) {
          for (let c = 0; c < lvl.cols; c += 1) {
            tiles[makeTileKey(c, r)] = `h_${lvl.level}_${c}_${r}`;
          }
        }
        return {
          level: lvl.level,
          width: lvl.width,
          height: lvl.height,
          cols: lvl.cols,
          rows: lvl.rows,
          tiles,
        };
      }),
    };

    const drawImageSpy = vi.fn();
    const mockCtx = {
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(),
      clip: vi.fn(),
      drawImage: drawImageSpy,
      fillRect: vi.fn(),
      globalAlpha: 1,
      imageSmoothingEnabled: true,
      imageSmoothingQuality: 'high',
    } as unknown as CanvasRenderingContext2D;

    const readyTileBitmap = { width: 512, height: 512 } as unknown as CanvasImageSource;
    const overviewBitmap = { width: 2048, height: 1280 } as unknown as CanvasImageSource;

    // Level 2 tiles not decoded yet (return null), Level 1 tiles ARE ready
    const result = drawBackdropToContext(
      mockCtx,
      1600,
      1000,
      {
        config: {
          assetId: 'a1',
          hash: 'h_main',
          mimeType: 'image/png',
          width: 8192,
          height: 5120,
          byteSize: 1024,
          opacity: 1,
          brightness: 1,
          bounds: [0, 0, 1600, 1000],
          tilePyramid: meta,
        },
        overviewImage: overviewBitmap,
        resolveTileImage: (hash) => (hash.startsWith('h_1_') ? readyTileBitmap : null),
      },
      { tx: -2000, ty: -1200, scale: 4, viewportWidth: 1200, viewportHeight: 800 },
      1,
    );

    expect(result.drewOverview).toBe(true);
    // Must have drawn fallback Level 1 tiles instead of dropping straight back to blurry overview
    expect(result.tilesDrawn).toBeGreaterThan(0);
    expect(drawImageSpy.mock.calls.length).toBeGreaterThan(1);
  });

  it('preserves native aspect ratio bounds and scales dynamic max zoom up to 16x for 14K images', () => {
    // Wide 14594x8322 (~1.7537:1) inside 1600x1000 (1.6:1) -> width 1600, centered vertically
    const wideA = computeAspectFitBounds(14594, 8322, 1600, 1000);
    const wideB = computeAspectFitBackdropBounds(14594, 8322, 1600, 1000);
    expect(wideA).toEqual(wideB);
    expect(wideA[0]).toBe(0);
    expect(wideA[2]).toBe(1600);
    expect(wideA[1]).toBeGreaterThan(40);
    expect(wideA[3]).toBeLessThan(960);
    expect(Math.abs((wideA[2] - wideA[0]) / (wideA[3] - wideA[1]) - 14594 / 8322)).toBeLessThan(
      0.002,
    );

    // Portrait 1000x2000 inside 1600x1000 -> height 1000, centered horizontally [550, 0, 1050, 1000]
    const portrait = resolveBackdropBounds({ width: 1000, height: 2000 }, 1600, 1000);
    expect(portrait).toEqual([550, 0, 1050, 1000]);

    // Dynamic max zoom (high-res backdrops unlock >= Math.max(16, native1to1Scale * 2.2) to cover 200%+ native pixels)
    expect(computeDynamicMaxZoom(1600, 1000, null)).toBe(6);
    expect(
      computeDynamicMaxZoom(1600, 1000, { width: 14594, height: 8322, bounds: wideA }),
    ).toBeGreaterThanOrEqual(20);
    expect(
      computeDynamicMaxZoom(1600, 1000, { width: 32000, height: 20000 }),
    ).toBeGreaterThanOrEqual(44);
  });
});
