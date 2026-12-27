import type { TerrainRaster } from '../engine/reconstruction/types';

/** Label solid interiors before sampling at mesh resolution. Grow back only
 * over source land, so a few ink pixels cannot weld opposite strait banks. */
function labelInteriors(land: Uint8Array, w: number, h: number, radius: number) {
  const groups = new Int32Array(land.length);
  const front = new Int32Array(land.length);
  let tail = 0, group = 0;
  const stride = w + 1;
  const sums = new Uint32Array(stride * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += land[y * w + x];
      sums[(y + 1) * stride + x + 1] = sums[y * stride + x + 1] + row;
    }
  }
  function grow(start: number, marker: number) {
    for (let i = start; i < tail; i++) {
      const p = front[i];
      for (const q of [p - w, p + w, p - 1, p + 1]) {
        if (!land[q] || groups[q] !== marker || Math.abs(p % w - q % w) > 1) continue;
        groups[q] = groups[p];
        front[tail++] = q;
      }
    }
  }
  // Two scales: split large shores across thin pen strokes first. Recover
  // detached islands in a second pass without joining already distinct shores.
  const sizes = radius === 0 ? [0] : [Math.ceil(radius * 1.5), Math.max(1, radius - 1)];
  for (const r of sizes) {
    const initial = tail;
    const side = r * 2 + 1;
    for (let y = r; y < h - r; y++) for (let x = r; x < w - r; x++) {
      const p = y * w + x;
      if (!land[p] || groups[p]) continue;
      const a = (y - r) * stride + x - r;
      const b = a + side * stride;
      if (sums[b + side] - sums[b] - sums[a + side] + sums[a] === side * side) groups[p] = -1;
    }
    for (let p = 0; p < land.length; p++) {
      if (groups[p] !== -1) continue;
      const start = tail;
      groups[p] = ++group;
      front[tail++] = p;
      grow(start, -1);
    }
    grow(initial, 0);
  }
  return groups;
}

/** Infer the background from common edge colours. Ratios remove paper shading
 * and ink hatching. Alpha masks and black/white charts take separate paths. */
export function readMapRaster(width: number, height: number, rgba: Uint8ClampedArray): TerrainRaster {
  const size = width * height;
  if (width < 16 || height < 16 || rgba.length !== size * 4) throw new Error('原图过小或像素数据不完整');
  const bins = new Map<number, number>();
  let transparent = 0, edge = 0, brightest = 0;
  const chroma = (i: number) => {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], scale = 255 / Math.max(1, r, g, b);
    return [(r - g) * scale, (g - b) * scale];
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dist = Math.min(x / width, 1 - x / width, y / height, 1 - y / height);
      if (dist < 0.025 || dist > 0.13) continue;
      const i = (y * width + x) * 4;
      edge++;
      if (rgba[i + 3] < 100) { transparent++; continue; }
      const [u, v] = chroma(i);
      const key = Math.round(u / 2) * 512 + Math.round(v / 2);
      const value = Math.max(rgba[i], rgba[i + 1], rgba[i + 2]);
      bins.set(key, (bins.get(key) ?? 0) + value);
      if (value > 155) brightest++;
    }
  }
  const key = [...bins].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  const u0 = Math.round(key / 512) * 2, v0 = (key - u0 * 256) * 2;
  const alpha = transparent > edge * 0.45;
  const neutral = Math.hypot(u0, v0) < 4;
  const colorSea = v0 < -6 && u0 < 0;
  const votes = new Uint8Array(size);
  const white = new Uint8Array(size);
  for (let p = 0; p < size; p++) {
    const i = p * 4;
    if (rgba[i + 3] < 100) continue;
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
    const [u, v] = chroma(i);
    const light = (r + g + b) / 3;
    const sea = neutral ? (light >= 128) === (brightest > edge / 2)
      : colorSea ? b > r + 6 && b > g - 4
      : Math.hypot(u - u0, v - v0) < 3.8 || light < 18 ||
          (light < 65 && Math.max(g, b) <= r + 4 && b <= g + 4) ||
          // Dense ochre engraving over parchment keeps the paper hue but adds ink.
          (v0 > 12 && u > u0 - 3 && v >= v0 - 1.5);
    if (alpha || !sea) votes[p] = 1;
    if (!neutral && !alpha && light > 198 && Math.max(r, g, b) - Math.min(r, g, b) < 18) white[p] = 1;
  }
  const land = new Uint8Array(size), ice = new Uint8Array(size);
  const radius = alpha || neutral ? 0 : Math.max(1, Math.round(width / 420));
  let count = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      if (radius && Math.min(x / width, y / height, 1 - x / width, 1 - y / height) < 0.017) continue;
      let n = 0, dry = 0, snow = 0;
      for (let j = Math.max(0, y - radius); j <= Math.min(height - 1, y + radius); j++) {
        for (let i = Math.max(0, x - radius); i <= Math.min(width - 1, x + radius); i++) {
          dry += votes[j * width + i];
          snow += white[j * width + i];
          n++;
        }
      }
      if (dry >= n * 0.47 || snow >= n * 0.28) {
        land[p] = 1;
        if (snow >= n * 0.28) ice[p] = 1;
        count++;
      }
    }
  }
  if (count < size * 0.002 || count > size * 0.97) throw new Error('海陆无法分离，请使用透明海洋或黑海白陆的轮廓图');
  const groups = labelInteriors(land, width, height, radius);
  // Small, isolated sepia engravings on paper can be as dark as the coast.
  // Exclude components dominated by brown ink, not nearby green/blue islands.
  const ink = new Map<number, number>();
  if (!alpha && !neutral && !colorSea && v0 > 12) {
    for (let i = 0; i < size; i++) {
      const g = groups[i];
      if (!g) continue;
      const r = rgba[i * 4], green = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
      const brown = r >= green && green > b + 8 && r < 150;
      ink.set(g, (ink.get(g) ?? 0) + (brown ? 1 : -2));
    }
  }
  let retained = 0;
  for (let i = 0; i < size; i++) {
    if (!groups[i] || (ink.get(groups[i]) ?? 0) > 0) land[i] = ice[i] = groups[i] = 0;
    else retained++;
  }
  if (retained < size * 0.002) throw new Error('无法识别连续陆地，请换用轮廓图');
  return { width, height, land, ice, groups };
}

export async function decodeMapRaster(file: Blob): Promise<TerrainRaster> {
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1440 / Math.max(bitmap.width, bitmap.height));
    const w = Math.round(bitmap.width * scale), h = Math.round(bitmap.height * scale);
    if (w < 16 || h < 16) throw new Error('原图过小或过于狭长，请换用完整的世界地图');
    // Resizing a textured map via drawImage produces different coastlines on
    // GPU and software canvases. Read unscaled tiles, then average identical
    // source rectangles on every device. Limit staging memory to a 2K tile.
    const xStep = Math.max(1, Math.floor(2048 * w / bitmap.width));
    const yStep = Math.max(1, Math.floor(2048 * h / bitmap.height));
    const edge = (len: number, src: number) =>
      Array.from({length: len + 1}, (_, i) => Math.round(i * src / len));
    const xs = edge(w, bitmap.width), ys = edge(h, bitmap.height);
    canvas.width = Math.min(bitmap.width, Math.ceil(xStep * bitmap.width / w));
    canvas.height = Math.min(bitmap.height, Math.ceil(yStep * bitmap.height / h));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('无法读取原图像素');
    ctx.imageSmoothingEnabled = false;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += yStep) {
      const endY = Math.min(h, y + yStep), dh = ys[endY] - ys[y];
      for (let x = 0; x < w; x += xStep) {
        const endX = Math.min(w, x + xStep), dw = xs[endX] - xs[x];
        ctx.clearRect(0, 0, dw, dh);
        ctx.drawImage(bitmap, xs[x], ys[y], dw, dh, 0, 0, dw, dh);
        const src = ctx.getImageData(0, 0, dw, dh).data;
        for (let j = y; j < endY; j++) for (let i = x; i < endX; i++) {
          let red = 0, green = 0, blue = 0, alpha = 0;
          for (let v = ys[j]; v < ys[j + 1]; v++) {
            let p = ((v - ys[y]) * dw + xs[i] - xs[x]) * 4;
            for (let u = xs[i]; u < xs[i + 1]; u++, p += 4) {
              const a = src[p + 3];
              red += a * src[p];
              green += a * src[p + 1];
              blue += a * src[p + 2];
              alpha += a;
            }
          }
          if (!alpha) continue;
          const k = 4 * (j * w + i);
          rgba[k] = red / alpha;
          rgba[k + 1] = green / alpha;
          rgba[k + 2] = blue / alpha;
          rgba[k + 3] = alpha / ((xs[i + 1] - xs[i]) * (ys[j + 1] - ys[j]));
        }
      }
    }
    return readMapRaster(w, h, rgba);
  } finally {
    bitmap.close();
  }
}
