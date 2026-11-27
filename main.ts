// PNG squeeze: shrink 1280x720 screenshots losslessly.
// Strategy: decode to RGBA, pick the smallest colour type per instance
// (palette for <=256 distinct colours, grey for grey, RGB when opaque,
// RGBA otherwise), filter each row by the minimum-signed-sum heuristic,
// and deflate at level 9 trying a couple of zlib strategies.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC-32 ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG chunk writing ----------
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG decoding (to RGBA) ----------
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!header) throw new Error('no IHDR');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = (palette as Uint8Array).length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = (palette as Uint8Array)[e * 3];
      rgba[d + 1] = (palette as Uint8Array)[e * 3 + 1];
      rgba[d + 2] = (palette as Uint8Array)[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- Filtering ----------
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
// The raw data of an image of `samples` (height rows of width x bpp samples):
// each row behind its filter byte. `choose` is a filter type (0 to 4) for
// every row, or 'minsum': each row the type whose filtered bytes have the
// least signed sum, the lower type on a tie.
function filterImage(samples: Uint8Array, width: number, height: number, bpp: number, choose: number | 'minsum'): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let type = choose;
    if (choose === 'minsum') {
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        const s = signedSum(trial[t]);
        if (s < best) {
          best = s;
          type = t;
        }
      }
      raw.set(trial[type as number], y * (stride + 1) + 1);
    } else {
      filterRow(type, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    }
    raw[y * (stride + 1)] = type as number;
  }
  return raw;
}

// ---------- Encoding one image ----------
// Time guard: the harness allows 60s for the whole set; stop trying new
// options after 45s and keep the best found so far.
const START = Date.now();
const DEADLINE = START + 45000;
const timeLeft = (): number => DEADLINE - Date.now();

interface Candidate {
  colourType: number;
  samples: Uint8Array;
  palette: Uint8Array | null;
  trns: Uint8Array | null;
}

function buildPng(colourType: number, width: number, height: number, comp: Uint8Array, palette: Uint8Array | null, trns: Uint8Array | null): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, colourType)]];
  if (palette !== null) {
    chunks.push(['PLTE', palette]);
    if (trns !== null) chunks.push(['tRNS', trns]);
  }
  chunks.push(['IDAT', new Uint8Array(comp)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Try every fixed filter (then minsum), deflate each at level 9 with
// strategies 0 and 1, keep the smallest PNG for this candidate.
function trialCandidate(c: Candidate, width: number, height: number): Uint8Array | null {
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[c.colourType] as number;
  let best: Uint8Array | null = null;
  for (const filter of [0, 1, 2, 3, 4] as const) {
    if (best !== null && timeLeft() < 1500) break;
    const raw = filterImage(c.samples, width, height, bpp, filter);
    for (const strategy of [0, 1]) {
      if (best !== null && timeLeft() < 800) break;
      const comp = deflateSync(raw, { level: 9, strategy });
      const png = buildPng(c.colourType, width, height, comp, c.palette, c.trns);
      if (best === null || png.length < best.length) best = png;
    }
  }
  return best;
}

function encodePng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const n = width * height;
  // Analyse: distinct RGBA colours, all opaque, all grey.
  const seen = new Map<number, number>();
  let allOpaque = true;
  let allGrey = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    if (seen.size <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!seen.has(key)) seen.set(key, seen.size);
    }
  }
  const distinct = seen.size;
  const candidates: Candidate[] = [];
  if (distinct <= 256) {
    // Palette: 1 byte per pixel. Two orders: luminance-sorted first
    // (similar colours get nearby indices, so the index image is smooth),
    // then first occurrence.
    const quads: number[] = [...seen.keys()];
    const byLum = [...quads].sort((p, q) => {
      const lp = 0.299 * ((p >>> 24) & 0xff) + 0.587 * ((p >>> 16) & 0xff) + 0.114 * ((p >>> 8) & 0xff);
      const lq = 0.299 * ((q >>> 24) & 0xff) + 0.587 * ((q >>> 16) & 0xff) + 0.114 * ((q >>> 8) & 0xff);
      return lp - lq || p - q;
    });
    for (const order of [byLum, quads]) {
      const palette = new Uint8Array(distinct * 3);
      const trns = new Uint8Array(distinct);
      let hasAlpha = false;
      const indexOf = new Map<number, number>();
      order.forEach((key, idx) => {
        indexOf.set(key, idx);
        palette[idx * 3] = (key >>> 24) & 0xff;
        palette[idx * 3 + 1] = (key >>> 16) & 0xff;
        palette[idx * 3 + 2] = (key >>> 8) & 0xff;
        trns[idx] = key & 0xff;
        if ((key & 0xff) !== 255) hasAlpha = true;
      });
      const samples = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const key = (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
        samples[i] = indexOf.get(key) as number;
      }
      candidates.push({ colourType: 3, samples, palette, trns: hasAlpha ? trns : null });
    }
    if (allGrey && allOpaque) {
      // Grey as a plain 1-byte-per-pixel image is a strong alternative.
      const samples = new Uint8Array(n);
      for (let i = 0; i < n; i++) samples[i] = rgba[i * 4];
      candidates.push({ colourType: 0, samples, palette: null, trns: null });
    }
  } else if (allGrey && allOpaque) {
    const samples = new Uint8Array(n);
    for (let i = 0; i < n; i++) samples[i] = rgba[i * 4];
    candidates.push({ colourType: 0, samples, palette: null, trns: null });
  } else if (allGrey) {
    const samples = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      samples[i * 2] = rgba[i * 4];
      samples[i * 2 + 1] = rgba[i * 4 + 3];
    }
    candidates.push({ colourType: 4, samples, palette: null, trns: null });
  } else if (allOpaque) {
    const rgb = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      rgb[i * 3] = rgba[i * 4];
      rgb[i * 3 + 1] = rgba[i * 4 + 1];
      rgb[i * 3 + 2] = rgba[i * 4 + 2];
    }
    candidates.push({ colourType: 2, samples: rgb, palette: null, trns: null });
    candidates.push({ colourType: 6, samples: rgba, palette: null, trns: null });
  } else {
    candidates.push({ colourType: 6, samples: rgba, palette: null, trns: null });
  }
  let best: Uint8Array | null = null;
  for (const c of candidates) {
    const png = trialCandidate(c, width, height);
    if (png !== null && (best === null || png.length < best.length)) best = png;
    if (timeLeft() < 1500) break;
  }
  if (best === null) throw new Error('no encoding produced');
  return best;
}

// ---------- Driver ----------
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodePng(image.rgba, image.width, image.height));
}
