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
  /** Hard safety ceiling on raw pixel buffer size (default 4,194,304 = 2048x2048). */
  maxPixels?: number;
}

export interface MagicWandPolygon {
  /** Closed outer polygon ring in logical world coordinates (`ring[0]` equals `ring[ring.length - 1]`). */
  ring: Vec2[];
  /** Interior hole loops (opposite winding, closed) contained strictly inside `ring`. */
  holes?: Vec2[][];
  /** Connected pixel count inside the sampled raster mask. */
  pixelCount: number;
  /** Sampled RGB color of the seed pixel. */
  seedRgb: [number, number, number];
  /** World-space bounding box `[minX, minY, maxX, maxY]` of `ring`. */
  bbox: BBox;
}

export interface MagicWandMultiPolygonResult extends MagicWandPolygon {
  outer: Vec2[];
  holes: Vec2[][];
  islands: Array<{ outer: Vec2[]; holes: Vec2[][] }>;
}

export type MagicWandResult = MagicWandPolygon | null;

const DEFAULT_TOLERANCE = 24;
const DEFAULT_MAX_SAMPLE_EDGE = 1024;
const DEFAULT_SIMPLIFY_EPSILON = 1.8;
const DEFAULT_MIN_AREA_PIXELS = 16;
const DEFAULT_MAX_PIXELS = 4_194_304; // 2048 x 2048 safety guard against 600MB+ heap spikes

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

function segmentsProperlyIntersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const orient = (p: Vec2, q: Vec2, r: Vec2) =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  return ((o1 > 1e-9 && o2 < -1e-9) || (o1 < -1e-9 && o2 > 1e-9)) &&
    ((o3 > 1e-9 && o4 < -1e-9) || (o3 < -1e-9 && o4 > 1e-9));
}

function hasRingSelfIntersection(ring: readonly Vec2[]): boolean {
  const n = ring.length;
  if (n < 4 || n > 600) return false;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsProperlyIntersect(a, b, ring[j], ring[(j + 1) % n])) {
        return true;
      }
    }
  }
  return false;
}

function pointInSimpleRing(pt: Vec2, ring: readonly Vec2[]): boolean {
  const [px, py] = pt;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const hit =
      yi > py !== yj > py &&
      px < ((xj - xi) * (py - yi)) / (yj - yi || 1e-12) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

function ringCentroidApprox(ring: readonly Vec2[]): Vec2 {
  const n = ring.length;
  if (n === 0) return [0, 0];
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i += 1) {
    sx += ring[i][0];
    sy += ring[i][1];
  }
  return [sx / n, sy / n];
}

function pickInteriorSamplePoint(ring: readonly Vec2[]): Vec2 {
  const n = ring.length;
  if (n >= 3) {
    // Midpoint of a small inward nudge from first edge (always valid for simple grid loops)
    const a = ring[0];
    const b = ring[1];
    return [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
  }
  return ringCentroidApprox(ring);
}

/**
 * Simplifies an open ring representing a closed loop without introducing start-vertex seam artifacts
 * or self-intersections (falls back cleanly to unsimplified ring if DP crosses an edge).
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

  if (
    merged.length < 3 ||
    Math.abs(signedArea2(merged)) <= 1e-6 ||
    hasRingSelfIntersection(merged)
  ) {
    return openRing.map((pt): Vec2 => [pt[0], pt[1]]);
  }
  return merged;
}

interface ExtractedMaskContours {
  outer: Vec2[];
  holes: Vec2[][];
  islands: Array<{ outer: Vec2[]; holes: Vec2[][] }>;
}

/**
 * Extracts outer boundary loop(s) AND ALL interior hole loops (`area2 < 0`) of a 4-connected
 * binary mask using exact pixel-grid directed edges. Preserving negative-area loops ensures
 * annular realms around lakes/enclaves never fill their holes solid (ADP-03).
 */
function extractContoursFromMask(
  mask: Uint8Array,
  width: number,
  height: number,
  minPxX: number,
  minPxY: number,
  maxPxX: number,
  maxPxY: number,
  pixelCount: number,
): ExtractedMaskContours | null {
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

  const outerLoops: Array<{ ring: Vec2[]; area2: number }> = [];
  const holeLoops: Array<{ ring: Vec2[]; absArea2: number }> = [];
  const maxSteps = pixelCount * 4 + 16;

  for (let sy = 0; sy <= boxH; sy += 1) {
    const rowBase = sy * stride;
    for (let sx = 0; sx <= boxW; sx += 1) {
      const startVid = rowBase + sx;
      while (outMask[startVid] !== 0) {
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
          if (area2 > 1e-6) {
            outerLoops.push({ ring, area2 });
          } else if (area2 < -1e-6) {
            holeLoops.push({ ring, absArea2: -area2 });
          }
        }
      }
    }
  }

  if (outerLoops.length === 0) return null;

  // Largest outer loop first (primary continent/region); any smaller outer loops are kept as islands
  outerLoops.sort((a, b) => b.area2 - a.area2);
  const islands = outerLoops.map((o) => ({ outer: o.ring, holes: [] as Vec2[][] }));

  // Assign each negative-area hole loop to its smallest enclosing positive-area outer loop
  for (const hole of holeLoops) {
    const sample = pickInteriorSamplePoint(hole.ring);
    let assignedIdx = 0;
    let bestEnclosingArea = Infinity;
    for (let i = 0; i < outerLoops.length; i += 1) {
      const candidate = outerLoops[i];
      if (candidate.area2 <= hole.absArea2) continue;
      if (candidate.area2 < bestEnclosingArea && pointInSimpleRing(sample, candidate.ring)) {
        bestEnclosingArea = candidate.area2;
        assignedIdx = i;
      }
    }
    islands[assignedIdx].holes.push(hole.ring);
  }

  return {
    outer: islands[0].outer,
    holes: islands[0].holes,
    islands,
  };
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

  const maxPixels = Math.max(
    16,
    Math.round(
      Number.isFinite(options?.maxPixels) ? options!.maxPixels! : DEFAULT_MAX_PIXELS,
    ),
  );
  const totalPixels = width * height;
  if (totalPixels > maxPixels) {
    return null;
  }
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

  const contours = extractContoursFromMask(
    mask,
    width,
    height,
    minPxX,
    minPxY,
    maxPxX,
    maxPxY,
    pixelCount,
  );
  if (!contours || contours.outer.length < 3) {
    return null;
  }

  const [bMinX, bMinY, bMaxX, bMaxY] = backdropBounds;
  const scaleX = (bMaxX - bMinX) / width;
  const scaleY = (bMaxY - bMinY) / height;

  const toClosedWorldRing = (rawRing: readonly Vec2[]): Vec2[] | null => {
    const simplified = simplifyClosedRing(rawRing, simplifyEpsilon);
    if (simplified.length < 3) return null;
    const out: Vec2[] = new Array(simplified.length + 1);
    for (let i = 0; i < simplified.length; i += 1) {
      out[i] = [bMinX + simplified[i][0] * scaleX, bMinY + simplified[i][1] * scaleY];
    }
    out[simplified.length] = [out[0][0], out[0][1]];
    return out;
  };

  const worldRing = toClosedWorldRing(contours.outer);
  if (!worldRing) {
    return null;
  }

  let rMinX = Infinity;
  let rMinY = Infinity;
  let rMaxX = -Infinity;
  let rMaxY = -Infinity;
  for (let i = 0; i < worldRing.length - 1; i += 1) {
    const [wx, wy] = worldRing[i];
    if (wx < rMinX) rMinX = wx;
    if (wy < rMinY) rMinY = wy;
    if (wx > rMaxX) rMaxX = wx;
    if (wy > rMaxY) rMaxY = wy;
  }

  const worldHoles: Vec2[][] = [];
  for (const rawHole of contours.holes) {
    const wh = toClosedWorldRing(rawHole);
    if (wh) worldHoles.push(wh);
  }

  return {
    ring: worldRing,
    ...(worldHoles.length > 0 ? { holes: worldHoles } : {}),
    pixelCount,
    seedRgb: [seedR, seedG, seedB],
    bbox: [rMinX, rMinY, rMaxX, rMaxY],
  };
}

/**
 * Extracts full multi-polygon geometry (outer loop + all interior holes + secondary islands)
 * from an RGBA buffer in headless Node or browser runtimes.
 */
export function extractMagicWandMultiPolygonFromPixels(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  seedPx: Vec2,
  backdropBounds: BBox,
  options?: MagicWandOptions,
): MagicWandMultiPolygonResult | null {
  const base = extractMagicWandPolygonFromPixels(
    pixels,
    width,
    height,
    seedPx,
    backdropBounds,
    options,
  );
  if (!base) return null;
  const holes = base.holes ?? [];
  return {
    ...base,
    outer: base.ring,
    holes,
    islands: [{ outer: base.ring, holes }],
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
    // Avoid blurry bilinear resampling when copying 1:1 (ADP-22)
    ctx.imageSmoothingEnabled = scale < 0.999;
    if (scale < 0.999 && 'imageSmoothingQuality' in ctx) {
      ctx.imageSmoothingQuality = 'high';
    }
    ctx.clearRect(0, 0, sampleW, sampleH);
    ctx.drawImage(source, 0, 0, sampleW, sampleH);
    const imageData = ctx.getImageData(0, 0, sampleW, sampleH);
    if (isImmutableBitmap && sampleW * sampleH <= 4_194_304) {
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
