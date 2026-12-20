/**
 * World Map Studio — Local Color Magic Wand Extractor (`src/adapters/magicWand.ts`)
 *
 * Pure TypeScript, zero React dependencies.
 * - `extractMagicWandPolygonFromPixels`: 100% headless Node-testable pipeline:
 *     1. Sample seed RGB (rejecting out-of-bounds or fully transparent pixels)
 *     2. Non-recursive 4-connected BFS flood fill within Euclidean RGB tolerance
 *     3. Exact pixel-grid directed boundary extraction (left-turn pinch resolution,
 *        guaranteed simple non-self-intersecting outer loop + collinear run merging)
 *     4. Iterative closed-ring Douglas-Peucker simplification
 *     5. Linear coordinate mapping into logical world `backdropBounds`
 * - `extractMagicWandPolygonFromImage`: browser-side downsampled offscreen canvas
 *   wrapper (`<= maxSampleEdge`, default 1024px) mapping world click -> world polygon.
 */

import type { BBox, Vec2 } from '../schema/types';

export interface MagicWandOptions {
  /** Maximum Euclidean RGB color distance from seed pixel (default 24). */
  tolerance?: number;
  /** Maximum longest edge in pixels when downsampling a CanvasImageSource (default 1024). */
  maxSampleEdge?: number;
  /** Douglas-Peucker simplification tolerance in sample pixels (default 1.8). */
  simplifyEpsilon?: number;
  /** Minimum connected pixel count required to return a polygon (default 16). */
  minAreaPixels?: number;
}

export interface MagicWandPolygon {
  /** Closed polygon ring in logical world coordinates (`ring[0]` equals `ring[ring.length - 1]`). */
  ring: Vec2[];
  /** Connected pixel count inside the sampled raster mask. */
  pixelCount: number;
  /** Sampled RGB color of the seed pixel. */
  seedRgb: [number, number, number];
  /** World-space bounding box `[minX, minY, maxX, maxY]` of `ring`. */
  bbox: BBox;
}

export type MagicWandResult = MagicWandPolygon | null;

const DEFAULT_TOLERANCE = 24;
const DEFAULT_MAX_SAMPLE_EDGE = 1024;
const DEFAULT_SIMPLIFY_EPSILON = 1.8;
const DEFAULT_MIN_AREA_PIXELS = 16;

// Direction vectors in screen pixel coordinates (X right, Y down):
// 0 = East (+1, 0), 1 = South (0, +1), 2 = West (-1, 0), 3 = North (0, -1)
const DIR_DX = [1, 0, -1, 0] as const;
const DIR_DY = [0, 1, 0, -1] as const;

interface CachedImageSample {
  key: string;
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
}

const immutableBitmapSampleCache = new WeakMap<object, CachedImageSample>();

function isValidBounds(bounds: BBox): boolean {
  return (
    Array.isArray(bounds) &&
    bounds.length === 4 &&
    Number.isFinite(bounds[0]) &&
    Number.isFinite(bounds[1]) &&
    Number.isFinite(bounds[2]) &&
    Number.isFinite(bounds[3]) &&
    bounds[2] > bounds[0] &&
    bounds[3] > bounds[1]
  );
}

function signedArea2(ring: readonly Vec2[]): number {
  const n = ring.length;
  if (n < 3) return 0;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum;
}

function pointToSegmentDistSq(p: Vec2, a: Vec2, b: Vec2): number {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const wx = p[0] - a[0];
  const wy = p[1] - a[1];
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-12) {
    return wx * wx + wy * wy;
  }
  let t = (wx * vx + wy * vy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const dx = p[0] - (a[0] + t * vx);
  const dy = p[1] - (a[1] + t * vy);
  return dx * dx + dy * dy;
}

/**
 * Non-recursive Douglas-Peucker simplification for an open polyline.
 */
function simplifyOpenDouglasPeucker(
  points: readonly Vec2[],
  epsilon: number,
): Vec2[] {
  const n = points.length;
  if (n <= 2 || epsilon <= 0) {
    return points.map((pt): Vec2 => [pt[0], pt[1]]);
  }

  const epsSq = epsilon * epsilon;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  // Iterative stack of [startIdx, endIdx] ranges
  const stack: number[] = [0, n - 1];
  while (stack.length >= 2) {
    const end = stack.pop()!;
    const start = stack.pop()!;
    if (end - start <= 1) continue;

    const a = points[start];
    const b = points[end];
    let maxDistSq = -1;
    let splitIdx = -1;

    for (let i = start + 1; i < end; i += 1) {
      const d2 = pointToSegmentDistSq(points[i], a, b);
      if (d2 > maxDistSq) {
        maxDistSq = d2;
        splitIdx = i;
      }
    }

    if (splitIdx >= 0 && maxDistSq > epsSq) {
      keep[splitIdx] = 1;
      stack.push(start, splitIdx, splitIdx, end);
    }
  }

  const out: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    if (keep[i] === 1) {
      out.push([points[i][0], points[i][1]]);
    }
  }
  return out;
}

/**
 * Simplifies an open ring representing a closed loop without introducing start-vertex seam artifacts
 * by splitting at two diametrically extreme vertices before running Douglas-Peucker.
 */
function simplifyClosedRing(openRing: readonly Vec2[], epsilon: number): Vec2[] {
  const n = openRing.length;
  if (n <= 3 || epsilon <= 0) {
    return openRing.map((pt): Vec2 => [pt[0], pt[1]]);
  }

  // Pick deterministic extreme anchor A (min X, then min Y) and farthest vertex B from A
  let idxA = 0;
  for (let i = 1; i < n; i += 1) {
    const p = openRing[i];
    const best = openRing[idxA];
    if (p[0] < best[0] || (p[0] === best[0] && p[1] < best[1])) {
      idxA = i;
    }
  }

  let idxB = (idxA + 1) % n;
  let maxDistSq = -1;
  const ptA = openRing[idxA];
  for (let i = 0; i < n; i += 1) {
    if (i === idxA) continue;
    const dx = openRing[i][0] - ptA[0];
    const dy = openRing[i][1] - ptA[1];
    const d2 = dx * dx + dy * dy;
    if (d2 > maxDistSq) {
      maxDistSq = d2;
      idxB = i;
    }
  }

  const chain1: Vec2[] = [];
  for (let i = idxA; ; i = (i + 1) % n) {
    chain1.push(openRing[i]);
    if (i === idxB) break;
  }

  const chain2: Vec2[] = [];
  for (let i = idxB; ; i = (i + 1) % n) {
    chain2.push(openRing[i]);
    if (i === idxA) break;
  }

  const simp1 = simplifyOpenDouglasPeucker(chain1, epsilon);
  const simp2 = simplifyOpenDouglasPeucker(chain2, epsilon);

  const merged: Vec2[] = [];
  for (let i = 0; i < simp1.length - 1; i += 1) {
    merged.push(simp1[i]);
  }
  for (let i = 0; i < simp2.length - 1; i += 1) {
    merged.push(simp2[i]);
  }

  if (merged.length < 3 || Math.abs(signedArea2(merged)) <= 1e-6) {
    return openRing.map((pt): Vec2 => [pt[0], pt[1]]);
  }
  return merged;
}

/**
 * Extracts the unique outer boundary ring of a 4-connected binary mask using exact pixel-grid
 * directed edges. Preferring left turns at diagonal pinch corners guarantees zero self-crossings
 * and isolates interior holes into negative-area loops separate from the positive-area outer loop.
 */
function extractOuterContourFromMask(
  mask: Uint8Array,
  width: number,
  height: number,
  minPxX: number,
  minPxY: number,
  maxPxX: number,
  maxPxY: number,
  pixelCount: number,
): Vec2[] | null {
  const boxW = maxPxX - minPxX + 1;
  const boxH = maxPxY - minPxY + 1;
  const stride = boxW + 1;
  const outMask = new Uint8Array(stride * (boxH + 1));

  // Emit directed boundary edges (mask on right, non-mask on left => positive signed area for outer loop)
  for (let y = minPxY; y <= maxPxY; y += 1) {
    const rowOff = y * width;
    const ly = y - minPxY;
    for (let x = minPxX; x <= maxPxX; x += 1) {
      if (mask[rowOff + x] === 0) continue;
      const lx = x - minPxX;

      // Top edge -> East
      if (y === 0 || mask[rowOff - width + x] === 0) {
        outMask[ly * stride + lx] |= 1 << 0;
      }
      // Right edge -> South
      if (x === width - 1 || mask[rowOff + x + 1] === 0) {
        outMask[ly * stride + (lx + 1)] |= 1 << 1;
      }
      // Bottom edge -> West
      if (y === height - 1 || mask[rowOff + width + x] === 0) {
        outMask[(ly + 1) * stride + (lx + 1)] |= 1 << 2;
      }
      // Left edge -> North
      if (x === 0 || mask[rowOff + x - 1] === 0) {
        outMask[(ly + 1) * stride + lx] |= 1 << 3;
      }
    }
  }

  let bestOuterRing: Vec2[] | null = null;
  let bestOuterArea2 = 0;
  const maxSteps = pixelCount * 4 + 16;

  for (let sy = 0; sy <= boxH; sy += 1) {
    const rowBase = sy * stride;
    for (let sx = 0; sx <= boxW; sx += 1) {
      const startVid = rowBase + sx;
      while (outMask[startVid] !== 0) {
        // Pick first available outgoing direction at start vertex
        let firstDir = 0;
        const startBits = outMask[startVid];
        while (firstDir < 4 && (startBits & (1 << firstDir)) === 0) {
          firstDir += 1;
        }
        if (firstDir >= 4) break;

        outMask[startVid] &= ~(1 << firstDir);

        const ring: Vec2[] = [[sx + minPxX, sy + minPxY]];
        let cx = sx + DIR_DX[firstDir];
        let cy = sy + DIR_DY[firstDir];
        let prevDir = firstDir;
        let steps = 1;

        while (steps < maxSteps) {
          const vid = cy * stride + cx;
          let available = outMask[vid];
          const atStart = cx === sx && cy === sy;
          if (atStart) {
            available |= 1 << firstDir;
          }

          // Prefer left turn -> straight -> right turn -> reverse so outside stays strictly on left
          let nextDir = -1;
          const dLeft = (prevDir + 3) & 3;
          const dStraight = prevDir;
          const dRight = (prevDir + 1) & 3;
          const dBack = (prevDir + 2) & 3;

          if ((available & (1 << dLeft)) !== 0) nextDir = dLeft;
          else if ((available & (1 << dStraight)) !== 0) nextDir = dStraight;
          else if ((available & (1 << dRight)) !== 0) nextDir = dRight;
          else if ((available & (1 << dBack)) !== 0) nextDir = dBack;

          if (nextDir < 0) break;

          if (atStart && nextDir === firstDir) {
            // Closed back cleanly onto starting edge; remove collinear start midpoint if needed
            if (prevDir === firstDir && ring.length > 3) {
              ring.shift();
            }
            break;
          }

          outMask[vid] &= ~(1 << nextDir);
          if (nextDir !== prevDir) {
            ring.push([cx + minPxX, cy + minPxY]);
          }
          cx += DIR_DX[nextDir];
          cy += DIR_DY[nextDir];
          prevDir = nextDir;
          steps += 1;
        }

        if (ring.length >= 3) {
          const area2 = signedArea2(ring);
          if (area2 > bestOuterArea2) {
            bestOuterArea2 = area2;
            bestOuterRing = ring;
          }
        }
      }
    }
  }

  return bestOuterRing;
}

/**
 * Headless magic wand polygon extraction directly from an RGBA `Uint8ClampedArray`.
 * Safe for Node unit tests, Web Workers, and browser runtimes alike.
 */
export function extractMagicWandPolygonFromPixels(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  seedPx: Vec2,
  backdropBounds: BBox,
  options?: MagicWandOptions,
): MagicWandResult {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    pixels.length < width * height * 4 ||
    !isValidBounds(backdropBounds)
  ) {
    return null;
  }

  if (!Array.isArray(seedPx) || !Number.isFinite(seedPx[0]) || !Number.isFinite(seedPx[1])) {
    return null;
  }

  const sx = Math.floor(seedPx[0]);
  const sy = Math.floor(seedPx[1]);
  if (sx < 0 || sx >= width || sy < 0 || sy >= height) {
    return null;
  }

  const tolerance = Math.max(
    0,
    Number.isFinite(options?.tolerance) ? options!.tolerance! : DEFAULT_TOLERANCE,
  );
  const tolSq = tolerance * tolerance;
  const minAreaPixels = Math.max(
    1,
    Math.round(
      Number.isFinite(options?.minAreaPixels)
        ? options!.minAreaPixels!
        : DEFAULT_MIN_AREA_PIXELS,
    ),
  );
  const simplifyEpsilon = Math.max(
    0,
    Number.isFinite(options?.simplifyEpsilon)
      ? options!.simplifyEpsilon!
      : DEFAULT_SIMPLIFY_EPSILON,
  );

  const seedIdx = sy * width + sx;
  const seedOff = seedIdx * 4;
  const seedR = pixels[seedOff];
  const seedG = pixels[seedOff + 1];
  const seedB = pixels[seedOff + 2];
  const seedA = pixels[seedOff + 3];

  // Reject clicks on fully transparent pixels
  if (seedA === 0) {
    return null;
  }

  const totalPixels = width * height;
  const mask = new Uint8Array(totalPixels);
  const queue = new Int32Array(totalPixels);
  let qHead = 0;
  let qTail = 0;

  mask[seedIdx] = 1;
  queue[qTail++] = seedIdx;

  let pixelCount = 0;
  let minPxX = sx;
  let maxPxX = sx;
  let minPxY = sy;
  let maxPxY = sy;

  const tryVisit = (nIdx: number): void => {
    if (mask[nIdx] !== 0) return;
    const off = nIdx * 4;
    if (pixels[off + 3] === 0) return;
    const dr = pixels[off] - seedR;
    const dg = pixels[off + 1] - seedG;
    const db = pixels[off + 2] - seedB;
    if (dr * dr + dg * dg + db * db <= tolSq) {
      mask[nIdx] = 1;
      queue[qTail++] = nIdx;
    }
  };

  while (qHead < qTail) {
    const idx = queue[qHead++];
    const x = idx % width;
    const y = (idx - x) / width;

    pixelCount += 1;
    if (x < minPxX) minPxX = x;
    if (x > maxPxX) maxPxX = x;
    if (y < minPxY) minPxY = y;
    if (y > maxPxY) maxPxY = y;

    if (x > 0) tryVisit(idx - 1);
    if (x + 1 < width) tryVisit(idx + 1);
    if (y > 0) tryVisit(idx - width);
    if (y + 1 < height) tryVisit(idx + width);
  }

  if (pixelCount < minAreaPixels) {
    return null;
  }

  const rawOuter = extractOuterContourFromMask(
    mask,
    width,
    height,
    minPxX,
    minPxY,
    maxPxX,
    maxPxY,
    pixelCount,
  );
  if (!rawOuter || rawOuter.length < 3) {
    return null;
  }

  const simplified = simplifyClosedRing(rawOuter, simplifyEpsilon);
  if (simplified.length < 3) {
    return null;
  }

  const [bMinX, bMinY, bMaxX, bMaxY] = backdropBounds;
  const scaleX = (bMaxX - bMinX) / width;
  const scaleY = (bMaxY - bMinY) / height;

  let rMinX = Infinity;
  let rMinY = Infinity;
  let rMaxX = -Infinity;
  let rMaxY = -Infinity;

  const worldRing: Vec2[] = new Array(simplified.length + 1);
  for (let i = 0; i < simplified.length; i += 1) {
    const wx = bMinX + simplified[i][0] * scaleX;
    const wy = bMinY + simplified[i][1] * scaleY;
    worldRing[i] = [wx, wy];
    if (wx < rMinX) rMinX = wx;
    if (wy < rMinY) rMinY = wy;
    if (wx > rMaxX) rMaxX = wx;
    if (wy > rMaxY) rMaxY = wy;
  }
  // Explicitly close ring (`ring[0]` === `ring[ring.length - 1]`)
  worldRing[simplified.length] = [worldRing[0][0], worldRing[0][1]];

  return {
    ring: worldRing,
    pixelCount,
    seedRgb: [seedR, seedG, seedB],
    bbox: [rMinX, rMinY, rMaxX, rMaxY],
  };
}

function getCanvasImageSourceSize(
  source: CanvasImageSource,
): { width: number; height: number } | null {
  if (!source || typeof source !== 'object') {
    return null;
  }
  const rec = source as unknown as Record<string, unknown>;
  const width =
    typeof rec.naturalWidth === 'number' && rec.naturalWidth > 0
      ? rec.naturalWidth
      : typeof rec.videoWidth === 'number' && rec.videoWidth > 0
        ? rec.videoWidth
        : typeof rec.width === 'number' && rec.width > 0
          ? rec.width
          : 0;
  const height =
    typeof rec.naturalHeight === 'number' && rec.naturalHeight > 0
      ? rec.naturalHeight
      : typeof rec.videoHeight === 'number' && rec.videoHeight > 0
        ? rec.videoHeight
        : typeof rec.height === 'number' && rec.height > 0
          ? rec.height
          : 0;

  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

function sampleImageToPixels(
  source: CanvasImageSource,
  srcWidth: number,
  srcHeight: number,
  maxSampleEdge: number,
): { width: number; height: number; pixels: Uint8ClampedArray } | null {
  const maxDim = Math.max(srcWidth, srcHeight);
  const scale = maxDim > maxSampleEdge ? maxSampleEdge / maxDim : 1;
  const sampleW = Math.max(1, Math.round(srcWidth * scale));
  const sampleH = Math.max(1, Math.round(srcHeight * scale));

  // Immutable ImageBitmap instances can safely reuse their downsampled RGBA buffer across clicks
  const isImmutableBitmap =
    typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap;
  const cacheKey = `${srcWidth}x${srcHeight}@${sampleW}x${sampleH}`;
  if (isImmutableBitmap) {
    const cached = immutableBitmapSampleCache.get(source);
    if (cached && cached.key === cacheKey) {
      return { width: cached.width, height: cached.height, pixels: cached.pixels };
    }
  }

  let ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas');
    canvas.width = sampleW;
    canvas.height = sampleH;
    ctx = canvas.getContext('2d', { willReadFrequently: true });
  } else if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(sampleW, sampleH);
    ctx = canvas.getContext('2d', { willReadFrequently: true });
  }

  if (!ctx) {
    return null;
  }

  try {
    ctx.clearRect(0, 0, sampleW, sampleH);
    ctx.drawImage(source, 0, 0, sampleW, sampleH);
    const imageData = ctx.getImageData(0, 0, sampleW, sampleH);
    if (isImmutableBitmap) {
      immutableBitmapSampleCache.set(source, {
        key: cacheKey,
        width: sampleW,
        height: sampleH,
        pixels: imageData.data,
      });
    }
    return {
      width: sampleW,
      height: sampleH,
      pixels: imageData.data,
    };
  } catch {
    return null;
  }
}

/**
 * Browser-side magic wand extractor: downsamples `source` proportionally to `<= maxSampleEdge`
 * (default 1024px) onto an offscreen canvas, maps `worldClick` into sample pixel space, and
 * delegates to `extractMagicWandPolygonFromPixels` to return a world-space closed polygon.
 */
export function extractMagicWandPolygonFromImage(
  source: CanvasImageSource,
  worldClick: Vec2,
  backdropBounds: BBox,
  options?: MagicWandOptions,
): MagicWandResult {
  if (
    !isValidBounds(backdropBounds) ||
    !Array.isArray(worldClick) ||
    !Number.isFinite(worldClick[0]) ||
    !Number.isFinite(worldClick[1])
  ) {
    return null;
  }

  const [minX, minY, maxX, maxY] = backdropBounds;
  if (
    worldClick[0] < minX ||
    worldClick[0] > maxX ||
    worldClick[1] < minY ||
    worldClick[1] > maxY
  ) {
    return null;
  }

  const srcSize = getCanvasImageSourceSize(source);
  if (!srcSize) {
    return null;
  }

  const maxSampleEdge = Math.max(
    16,
    Math.round(
      Number.isFinite(options?.maxSampleEdge)
        ? options!.maxSampleEdge!
        : DEFAULT_MAX_SAMPLE_EDGE,
    ),
  );

  const sampled = sampleImageToPixels(
    source,
    srcSize.width,
    srcSize.height,
    maxSampleEdge,
  );
  if (!sampled) {
    return null;
  }

  const u = (worldClick[0] - minX) / (maxX - minX);
  const v = (worldClick[1] - minY) / (maxY - minY);
  const px = Math.min(sampled.width - 1, Math.max(0, Math.floor(u * sampled.width)));
  const py = Math.min(sampled.height - 1, Math.max(0, Math.floor(v * sampled.height)));

  return extractMagicWandPolygonFromPixels(
    sampled.pixels,
    sampled.width,
    sampled.height,
    [px, py],
    backdropBounds,
    options,
  );
}
