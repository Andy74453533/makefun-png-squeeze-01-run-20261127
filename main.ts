// Squeeze screenshots into the smallest PNG, losslessly.
//
// Pipeline (all my own code, written for this entry):
//   1. Decode the input PNG to RGBA (own decoder: chunk walk, inflate, unfilter).
//   2. Analyse the pixels: how many distinct colours (up to 256), all opaque,
//      all grey, and whether a single fully-transparent value can be keyed.
//   3. Build every lossless form the image admits: palette (type 3, in count
//      order and in luminance order), grey (0), grey+alpha (4), RGB (2) with a
//      tRNS key, RGBA (6). Palette entries are ordered transparent-first so
//      tRNS stays short.
//   4. For each form, try several per-row filter plans (fixed filters, the
//      minimum-sum heuristic, fewest-distinct-pairs, and brute force: each row
//      tried under all five filters and weighed by a real deflate of that row
//      against the 32 KiB written before it). Screen every plan with zlib
//      level 6 and keep the smallest (stream bytes + PLTE/tRNS chunk cost).
//   5. Re-compress the winner at zlib level 9, memLevel 9, trying the default
//      and the filtered strategy, and write the PNG (IHDR, PLTE, tRNS, IDAT,
//      IEND only; bit depth 8, no interlace).
//
// Deterministic: no clock, no randomness, no environment-dependent choice.
// Runs as: node /bot/main.ts  (Node 22 strips the types natively).
// Input /input/<id>/image.png (or $MAKEFUN_INPUT_DIR), output
// /output/<id>/image.png (or $MAKEFUN_OUTPUT_DIR).
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;

// ---------------------------------------------------------------- CRC-32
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

// ---------------------------------------------------------------- PNG I/O
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode any bit-depth-8, non-interlaced PNG of colour type 0/2/3/4/6 to RGBA. */
function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let at = 8;
  while (at + 8 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      if (data[8] !== 8) throw new Error('bit depth is not 8');
      colourType = data[9];
      if (data[12] !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('unexpected inflated length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error(`bad filter type ${ft}`);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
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
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) out[i] = SIGNATURE[i];
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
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

// ---------------------------------------------------------------- Filters
/** Filter one row of `cur` (stride samples) against `prev` (or null) into `out`. */
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** Sum of a filtered row's bytes read as signed values, absolute. */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const BRUTE_CONTEXT = 32768;

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

/**
 * Filter every row of `samples` by `choice` into `raw` (height rows of
 * stride+1, filter byte first). 'brute' weighs each row's five filters by a
 * real deflate of that row against the 32 KiB written before it.
 */
function filterImage(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice, raw: Uint8Array): Uint8Array {
  const stride = width * bpp;
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') {
        stamp++;
        let n = 0;
        const row = trial[t].subarray(1);
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) {
            seen[pair] = stamp;
            n++;
          }
        }
        cost = n;
      } else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- Analysis
interface Colour {
  key: number;
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = ((r * 256 + g) * 256 + b) * 256 + a;
      const c = counts.get(key);
      if (c === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, c + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [];
  for (const [key, count] of counts) {
    colours.push({ key, r: (key >>> 24) & 0xff, g: (key >>> 16) & 0xff, b: (key >>> 8) & 0xff, a: key & 0xff, count });
  }
  return { opaque, grey, colours };
}

/**
 * The one fully-transparent value the image may key by tRNS instead of an
 * alpha channel: every non-opaque pixel is that exact value at alpha 0, and
 * no opaque pixel shares the value. Null when there is none.
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ---------------------------------------------------------------- Forms
interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/** Order palette entries: transparent ones first (by alpha), then by `order`.
 *  'count' orders the opaque entries by frequency, 'luminance' by luminance,
 *  'first' by first appearance in the image, 'greedy' by a nearest-neighbour
 *  walk through RGB space, so colours that sit next to each other in the
 *  image get neighbouring indices and the index stream stays smooth. */
function orderPalette(colours: Colour[], order: 'count' | 'luminance' | 'first' | 'greedy'): Colour[] {
  const lumOf = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  const transparent = colours.filter((c) => c.a !== 255).sort((x, y) => x.a - y.a || x.key - y.key);
  const opaque = colours.filter((c) => c.a === 255);
  if (order === 'greedy') {
    const remaining = [...opaque];
    const out: Colour[] = [...transparent];
    if (remaining.length > 0) {
      let bi = 0;
      for (let i = 1; i < remaining.length; i++) if (remaining[i].count > remaining[bi].count) bi = i;
      let cur = remaining[bi];
      remaining.splice(bi, 1);
      out.push(cur);
      while (remaining.length > 0) {
        let best = 0;
        let bestD = Infinity;
        for (let i = 0; i < remaining.length; i++) {
          const c = remaining[i];
          const dr = c.r - cur.r;
          const dg = c.g - cur.g;
          const db = c.b - cur.b;
          const d = dr * dr + dg * dg + db * db;
          if (d < bestD) {
            bestD = d;
            best = i;
          }
        }
        cur = remaining[best];
        remaining.splice(best, 1);
        out.push(cur);
      }
    }
    return out;
  }
  const rest = [...opaque].sort((x, y) => {
    if (order === 'luminance') return lumOf(x) - lumOf(y) || x.key - y.key;
    if (order === 'first') return 0;
    return y.count - x.count || x.key - y.key;
  });
  return [...transparent, ...rest];
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance' | 'first' | 'greedy'): Form {
  const entries = orderPalette(colours, order);
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.key, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] * 256 + rgba[d + 1]) * 256 + rgba[d + 2]) * 256 + rgba[d + 3];
    indices[i] = index.get(key) as number;
  }
  return {
    colourType: 3,
    bpp: 1,
    samples: indices,
    plte,
    trns,
    filters: order === 'count' ? [0] : [0, 'minsum', 'brute'],
  };
}

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    forms.push(paletteForm(rgba, colours, 'first'));
    forms.push(paletteForm(rgba, colours, 'greedy'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------- Optimal DEFLATE
// A zopfli-style optimal-parsing DEFLATE encoder, written for this entry:
// hash-chain LZ77 matching over the whole image, a lazy greedy pass to
// estimate symbol frequencies, optimal-parsing dynamic programming under the
// resulting dynamic Huffman costs (a second DP pass refines them), and
// per-block dynamic (or fixed) Huffman emission. A block's stream is kept
// only when it beats zlib's; encodeImage falls back to zlib otherwise.
// Bit order (verified against a real zlib stream): header fields and extra
// bits go LSB-first; a Huffman code goes MSB-first, so it is bit-reversed
// before it is written through the LSB-first writer.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM = new Int32Array(259);
const LEN_SYM_EXTRA = new Int32Array(259);
for (let s = 0; s < 29; s++) {
  const lo = LEN_BASE[s];
  const hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
  for (let l = lo; l <= hi; l++) {
    LEN_SYM[l] = 257 + s;
    LEN_SYM_EXTRA[l] = LEN_EXTRA[s];
  }
}
const DIST_SYM = new Int32Array(32769);
const DIST_SYM_EXTRA = new Int32Array(32769);
for (let s = 0; s < 30; s++) {
  const lo = DIST_BASE[s];
  const hi = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
  for (let d = lo; d <= hi; d++) {
    DIST_SYM[d] = s;
    DIST_SYM_EXTRA[d] = DIST_EXTRA[s];
  }
}
// Candidate match lengths the DP tries for a longest match of M: the largest
// length of each length-code range up to M (the cost of a match is constant
// inside a range, so only its largest length can be best), plus M itself.
const LEN_CANDS: number[][] = [];
for (let m = 3; m <= 258; m++) {
  const cands: number[] = [];
  for (let s = 0; s < 29; s++) {
    if (LEN_BASE[s] > m) break;
    const hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
    cands.push(Math.min(hi, m));
  }
  LEN_CANDS[m] = cands;
}

const FIXED_LIT_LEN = new Int32Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Int32Array(30).fill(5);

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * Code lengths (at most `maxLen`) for the given symbol frequencies: an
 * unlimited Huffman tree, its over-long leaves clamped to `maxLen`, then the
 * Kraft sum repaired to exactly 1 (a complete code, which inflate requires)
 * by repeatedly splitting the deepest shorter code and dropping one code at
 * `maxLen` — each step lowers the Kraft sum by exactly 2^-maxLen — and the
 * lengths finally reassigned by frequency, shortest to the most frequent.
 * Symbols with frequency 0 get length 0.
 */
function huffmanLengths(freq: Int32Array, maxLen: number): Int32Array {
  const n = freq.length;
  const lengths = new Int32Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  const m = syms.length;
  if (m === 0) return lengths;
  if (m === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  // Build an unlimited Huffman tree by repeated smallest-pair merging.
  const weight = new Float64Array(2 * m);
  const parent = new Int32Array(2 * m).fill(-1);
  for (let i = 0; i < m; i++) weight[i] = freq[syms[i]];
  const active: number[] = [];
  for (let i = 0; i < m; i++) active.push(i);
  let nodes = m;
  while (active.length > 1) {
    let b1 = -1;
    let b2 = -1;
    for (const a of active) {
      if (b1 === -1 || weight[a] < weight[b1] || (weight[a] === weight[b1] && a < b1)) {
        b2 = b1;
        b1 = a;
      } else if (b2 === -1 || weight[a] < weight[b2] || (weight[a] === weight[b2] && a < b2)) {
        b2 = a;
      }
    }
    const z = nodes++;
    weight[z] = weight[b1] + weight[b2];
    parent[b1] = z;
    parent[b2] = z;
    active.splice(active.indexOf(b1), 1);
    active.splice(active.indexOf(b2), 1);
    active.push(z);
  }
  for (let i = 0; i < m; i++) {
    let d = 0;
    let p = parent[i];
    while (p !== -1) {
      d++;
      p = parent[p];
    }
    lengths[syms[i]] = d;
  }
  // Clamp and count, in units of 2^-maxLen.
  const bl = new Int32Array(maxLen + 1);
  for (let i = 0; i < m; i++) {
    const l = Math.min(lengths[syms[i]], maxLen);
    lengths[syms[i]] = l;
    bl[l]++;
  }
  let units = 0;
  for (let l = 1; l <= maxLen; l++) units += bl[l] << (maxLen - l);
  const target = 1 << maxLen;
  while (units > target) {
    let c = maxLen - 1;
    while (c > 0 && bl[c] === 0) c--;
    bl[c]--;
    bl[c + 1] += 2;
    bl[maxLen]--;
    units -= 1;
  }
  // Reassign by frequency: shortest lengths to the most frequent symbols.
  const order = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
  let p = 0;
  for (let l = 1; l <= maxLen; l++) {
    for (let k = 0; k < bl[l]; k++) lengths[order[p++]] = l;
  }
  return lengths;
}

/** Canonical Huffman codes for the given lengths (code per symbol). */
function canonicalCodes(lengths: Int32Array): Int32Array {
  const n = lengths.length;
  const codes = new Int32Array(n);
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  if (maxLen === 0) return codes;
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let sym = 0; sym < n; sym++) {
    const l = lengths[sym];
    if (l > 0) codes[sym] = nextCode[l]++;
  }
  return codes;
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) r = (r << 1) | ((code >> i) & 1);
  return r;
}

/** An LSB-first bit writer: fields and extra bits go as-is, Huffman codes go
 *  through writeCode, which reverses them so they read MSB-first. */
class BitWriter {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  write(value: number, len: number): void {
    this.acc |= (value & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code: number, len: number): void {
    this.write(reverseBits(code, len), len);
  }
  finish(): Uint8Array {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

const MAX_CHAIN = 256;

/** The longest match (and its distance) starting at every position, plus the
 *  longest match within 1024 bytes: a nearer match is often cheaper than a
 *  slightly longer far one, and the DP weighs both. A 3-byte hash into
 *  chains of earlier positions, at most 32768 back. */
function findMatches(data: Uint8Array): { len: Uint16Array; dist: Int32Array; nearLen: Uint16Array; nearDist: Int32Array } {
  const n = data.length;
  const len = new Uint16Array(n);
  const dist = new Int32Array(n);
  const nearLen = new Uint16Array(n);
  const nearDist = new Int32Array(n);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i + 2 < n; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0x7fff;
    let cand = head[h];
    head[h] = i;
    prev[i] = cand;
    let bestLen = 0;
    let bestDist = 0;
    let bestNearLen = 0;
    let bestNearDist = 0;
    let steps = 0;
    const maxLen = Math.min(258, n - i);
    while (cand >= 0 && steps < MAX_CHAIN) {
      const d = i - cand;
      if (d > 32768) break;
      const near = d <= 1024;
      // A candidate can improve the overall best only by matching past
      // bestLen, and the near best only by matching past bestNearLen.
      if ((bestLen < maxLen && data[cand + bestLen] === data[i + bestLen]) ||
          (near && bestNearLen < maxLen && data[cand + bestNearLen] === data[i + bestNearLen])) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l >= 3) {
          if (l > bestLen) {
            bestLen = l;
            bestDist = d;
          }
          if (near && l > bestNearLen) {
            bestNearLen = l;
            bestNearDist = d;
          }
        }
        if (bestLen >= maxLen) break;
      }
      cand = prev[cand];
      steps++;
      // Near candidates are the most recent ones, so they are walked
      // first: once a good match is found, further (farther) candidates
      // rarely improve it enough to matter.
      if (bestLen >= 32 && steps >= 64) break;
    }
    len[i] = bestLen;
    dist[i] = bestDist;
    nearLen[i] = bestNearLen;
    nearDist[i] = bestNearDist;
  }
  return { len, dist, nearLen, nearDist };
}

/** Lazy greedy LZ77 pass over data[s, e): counts literal/length and
 *  distance symbol frequencies. Matches never cross the block end. */
function greedyPass(
  data: Uint8Array, s: number, e: number,
  matchLen: Uint16Array, matchDist: Int32Array,
  litFreq: Int32Array, distFreq: Int32Array,
): void {
  let i = s;
  while (i < e) {
    let ml = matchLen[i];
    if (ml > e - i) ml = e - i;
    if (ml >= 3) {
      if (i + 1 < e) {
        let ml2 = matchLen[i + 1];
        if (ml2 > e - (i + 1)) ml2 = e - (i + 1);
        if (ml2 > ml) {
          litFreq[data[i]]++;
          i++;
          continue;
        }
      }
      const d = matchDist[i];
      litFreq[LEN_SYM[ml]]++;
      distFreq[DIST_SYM[d]]++;
      i += ml;
    } else {
      litFreq[data[i]]++;
      i++;
    }
  }
}

/**
 * Optimal-parsing DP over data[s, e) under the given code lengths. The
 * sequence is written backwards into seqType/seqLit/seqLen/seqDist, occupying
 * [p, n); returns p. A symbol the cost model never saw is charged 15 bits.
 */
function dpPass(
  data: Uint8Array, s: number, e: number,
  matchLen: Uint16Array, matchDist: Int32Array,
  nearLen: Uint16Array, nearDist: Int32Array,
  litLen: Int32Array, distLen: Int32Array,
  cost: Int32Array, choiceLen: Uint16Array, choiceDist: Int32Array,
  seqType: Uint8Array, seqLit: Uint8Array, seqLen: Uint16Array, seqDist: Int32Array,
): number {
  const n = e - s;
  const INF = 0x3f3f3f3f;
  for (let i = 0; i <= n; i++) cost[i] = INF;
  cost[0] = 0;
  const lenCost = new Int32Array(259);
  for (let L = 3; L <= 258; L++) {
    const sym = LEN_SYM[L];
    lenCost[L] = (litLen[sym] > 0 ? litLen[sym] : 15) + LEN_SYM_EXTRA[L];
  }
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    const lit = data[s + i];
    const lc = ci + (litLen[lit] > 0 ? litLen[lit] : 15);
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      choiceLen[i + 1] = 0;
    }
    let ml = matchLen[s + i];
    if (ml > n - i) ml = n - i;
    if (ml >= 3) {
      // For any length up to the near match's length the near distance is
      // strictly cheaper, so one candidate list suffices: use the near
      // distance for lengths it covers, the far distance above them.
      const nl = nearLen[s + i];
      const nd = nearDist[s + i];
      const d = matchDist[s + i];
      const ds = DIST_SYM[d];
      const dCost = (distLen[ds] > 0 ? distLen[ds] : 15) + DIST_SYM_EXTRA[d];
      let nCost = 0;
      let nds = 0;
      if (nl >= 3) {
        nds = DIST_SYM[nd];
        nCost = (distLen[nds] > 0 ? distLen[nds] : 15) + DIST_SYM_EXTRA[nd];
      }
      const cands = LEN_CANDS[ml];
      for (let k = 0; k < cands.length; k++) {
        const L = cands[k];
        const base = ci + (L <= nl && nl >= 3 ? nCost : dCost);
        const c = base + lenCost[L];
        if (c < cost[i + L]) {
          cost[i + L] = c;
          choiceLen[i + L] = L;
          choiceDist[i + L] = L <= nl && nl >= 3 ? nd : d;
        }
      }
    }
  }
  let j = n;
  let p = n;
  while (j > 0) {
    const L = choiceLen[j];
    p--;
    if (L === 0) {
      seqType[p] = 0;
      seqLit[p] = data[s + j - 1];
      j--;
    } else {
      seqType[p] = 1;
      seqLen[p] = L;
      seqDist[p] = choiceDist[j];
      j -= L;
    }
  }
  return p;
}

/** Symbol frequencies of the sequence in seqType[p, n). */
function countSequence(
  seqType: Uint8Array, seqLit: Uint8Array, seqLen: Uint16Array, seqDist: Int32Array,
  p: number, n: number, litFreq: Int32Array, distFreq: Int32Array,
): void {
  for (let k = p; k < n; k++) {
    if (seqType[k] === 0) litFreq[seqLit[k]]++;
    else {
      litFreq[LEN_SYM[seqLen[k]]]++;
      distFreq[DIST_SYM[seqDist[k]]]++;
    }
  }
}

function countNonzero(lengths: Int32Array): number {
  let c = 0;
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) c++;
  return c;
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** The length sequence (lit lengths then dist lengths) run-length encoded
 *  into code-length symbols: [symbol, extra value, extra bits]. */
function rleLengths(seq: number[]): [number, number, number][] {
  const toks: [number, number, number][] = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 0;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const t = Math.min(r, 138);
        toks.push([18, t - 11, 7]);
        r -= t;
      }
      if (r >= 3) {
        toks.push([17, r - 3, 3]);
        r = 0;
      }
      while (r > 0) {
        toks.push([0, 0, 0]);
        r--;
      }
    } else {
      toks.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) {
        const t = Math.min(r, 6);
        toks.push([16, t - 3, 2]);
        r -= t;
      }
      while (r > 0) {
        toks.push([v, 0, 0]);
        r--;
      }
    }
    i += run;
  }
  return toks;
}

/** Everything one dynamic block header needs, from the two code lengths. */
function dynamicHeader(litLen: Int32Array, distLen: Int32Array): {
  hlit: number; hdist: number; hclen: number;
  toks: [number, number, number][]; clLen: Int32Array; clCodes: Int32Array;
} {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq: number[] = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  const toks = rleLengths(seq);
  const clFreq = new Int32Array(19);
  for (const [sym] of toks) clFreq[sym]++;
  const clLen = huffmanLengths(clFreq, 7);
  if (countNonzero(clLen) === 1) {
    // A one-symbol code-length code is incomplete, which inflate rejects:
    // give a second, unused symbol length 1 so the code is complete.
    for (const c of [0, 1, 2, 16, 17, 18]) {
      if (clLen[c] === 0) {
        clLen[c] = 1;
        break;
      }
    }
  }
  const clCodes = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  return { hlit, hdist, hclen, toks, clLen, clCodes };
}

/** Bits a dynamic block header costs. */
function dynamicHeaderBits(litLen: Int32Array, distLen: Int32Array): number {
  const { hclen, toks, clLen } = dynamicHeader(litLen, distLen);
  let bits = 3 + 5 + 5 + 4 + hclen * 3;
  for (const [sym, , eb] of toks) bits += clLen[sym] + eb;
  return bits;
}

/** Bits the sequence costs under the given code lengths, end of block included. */
function sequenceBits(
  seqType: Uint8Array, seqLit: Uint8Array, seqLen: Uint16Array, seqDist: Int32Array,
  p: number, n: number, litLen: Int32Array, distLen: Int32Array,
): number {
  let bits = litLen[256];
  for (let k = p; k < n; k++) {
    if (seqType[k] === 0) bits += litLen[seqLit[k]];
    else {
      const L = seqLen[k];
      const ls = LEN_SYM[L];
      bits += litLen[ls] + LEN_SYM_EXTRA[L];
      const D = seqDist[k];
      const ds = DIST_SYM[D];
      bits += distLen[ds] + DIST_SYM_EXTRA[D];
    }
  }
  return bits;
}

/** Write one block (dynamic or fixed Huffman, whichever is smaller) of the
 *  sequence in seqType[p, n) to the bit writer. */
function emitBlock(
  bw: BitWriter, isLast: boolean,
  seqType: Uint8Array, seqLit: Uint8Array, seqLen: Uint16Array, seqDist: Int32Array,
  p: number, n: number, litLen: Int32Array, distLen: Int32Array,
): void {
  const dynBits = dynamicHeaderBits(litLen, distLen) + sequenceBits(seqType, seqLit, seqLen, seqDist, p, n, litLen, distLen);
  const fixBits = 3 + sequenceBits(seqType, seqLit, seqLen, seqDist, p, n, FIXED_LIT_LEN, FIXED_DIST_LEN);
  if (dynBits <= fixBits) {
    const { hlit, hdist, hclen, toks, clLen, clCodes } = dynamicHeader(litLen, distLen);
    const litCodes = canonicalCodes(litLen);
    const distCodes = canonicalCodes(distLen);
    bw.write(isLast ? 1 : 0, 1);
    bw.write(2, 2);
    bw.write(hlit - 257, 5);
    bw.write(hdist - 1, 5);
    bw.write(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) bw.write(clLen[CL_ORDER[k]], 3);
    for (const [sym, extra, eb] of toks) {
      bw.writeCode(clCodes[sym], clLen[sym]);
      if (eb) bw.write(extra, eb);
    }
    for (let k = p; k < n; k++) {
      if (seqType[k] === 0) {
        bw.writeCode(litCodes[seqLit[k]], litLen[seqLit[k]]);
      } else {
        const L = seqLen[k];
        const ls = LEN_SYM[L];
        bw.writeCode(litCodes[ls], litLen[ls]);
        if (LEN_SYM_EXTRA[L]) bw.write(L - LEN_BASE[ls - 257], LEN_SYM_EXTRA[L]);
        const D = seqDist[k];
        const ds = DIST_SYM[D];
        bw.writeCode(distCodes[ds], distLen[ds]);
        if (DIST_SYM_EXTRA[D]) bw.write(D - DIST_BASE[ds], DIST_SYM_EXTRA[D]);
      }
    }
    bw.writeCode(litCodes[256], litLen[256]);
  } else {
    const litCodes = canonicalCodes(FIXED_LIT_LEN);
    const distCodes = canonicalCodes(FIXED_DIST_LEN);
    bw.write(isLast ? 1 : 0, 1);
    bw.write(1, 2);
    for (let k = p; k < n; k++) {
      if (seqType[k] === 0) {
        bw.writeCode(litCodes[seqLit[k]], FIXED_LIT_LEN[seqLit[k]]);
      } else {
        const L = seqLen[k];
        const ls = LEN_SYM[L];
        bw.writeCode(litCodes[ls], FIXED_LIT_LEN[ls]);
        if (LEN_SYM_EXTRA[L]) bw.write(L - LEN_BASE[ls - 257], LEN_SYM_EXTRA[L]);
        const D = seqDist[k];
        const ds = DIST_SYM[D];
        bw.writeCode(distCodes[ds], FIXED_DIST_LEN[ds]);
        if (DIST_SYM_EXTRA[D]) bw.write(D - DIST_BASE[ds], DIST_SYM_EXTRA[D]);
      }
    }
    bw.writeCode(litCodes[256], FIXED_LIT_LEN[256]);
  }
}

const OPT_BLOCK = 262144;
/** Optimal-parsing passes per block: each re-estimates the code lengths
 *  from the previous pass's sequence and re-parses. */
const DP_ROUNDS = 5;

/**
 * The zlib stream of `data` from the optimal-parsing encoder, or null when
 * the data is empty. Blocks are 256 KiB; matches may reach 32 KiB back across
 * a block boundary, as DEFLATE allows.
 */
function optimalDeflate(data: Uint8Array): Uint8Array | null {
  const n = data.length;
  if (n === 0) return null;
  const { len: matchLen, dist: matchDist, nearLen, nearDist } = findMatches(data);
  const bw = new BitWriter();
  const cost = new Int32Array(OPT_BLOCK + 1);
  const choiceLen = new Uint16Array(OPT_BLOCK + 1);
  const choiceDist = new Int32Array(OPT_BLOCK + 1);
  const seqType = new Uint8Array(OPT_BLOCK + 1);
  const seqLit = new Uint8Array(OPT_BLOCK + 1);
  const seqLen = new Uint16Array(OPT_BLOCK + 1);
  const seqDist = new Int32Array(OPT_BLOCK + 1);
  for (let s = 0; s < n; s += OPT_BLOCK) {
    const e = Math.min(n, s + OPT_BLOCK);
    const isLast = e === n;
    const bn = e - s;
    // Greedy pass -> first code lengths -> optimal-parsing DP, refined by
    // re-estimating the lengths from each DP pass's sequence.
    const litFreq = new Int32Array(288);
    const distFreq = new Int32Array(30);
    greedyPass(data, s, e, matchLen, matchDist, litFreq, distFreq);
    litFreq[256]++;
    let litLen = huffmanLengths(litFreq, 15);
    let distLen = huffmanLengths(distFreq, 15);
    let p = -1;
    for (let round = 0; round < DP_ROUNDS; round++) {
      p = dpPass(data, s, e, matchLen, matchDist, nearLen, nearDist, litLen, distLen, cost, choiceLen, choiceDist, seqType, seqLit, seqLen, seqDist);
      const f2 = new Int32Array(288);
      const g2 = new Int32Array(30);
      countSequence(seqType, seqLit, seqLen, seqDist, p, bn, f2, g2);
      f2[256]++;
      litLen = huffmanLengths(f2, 15);
      distLen = huffmanLengths(g2, 15);
    }
    // Final lengths from the sequence that will actually be written.
    const litFreqF = new Int32Array(288);
    const distFreqF = new Int32Array(30);
    countSequence(seqType, seqLit, seqLen, seqDist, p, bn, litFreqF, distFreqF);
    litFreqF[256]++;
    const litLenF = huffmanLengths(litFreqF, 15);
    const distLenF = huffmanLengths(distFreqF, 15);
    if (countNonzero(distLenF) < 2) {
      distLenF[0] = 1;
      distLenF[1] = 1;
    }
    emitBlock(bw, isLast, seqType, seqLit, seqLen, seqDist, p, bn, litLenF, distLenF);
  }
  const raw = bw.finish();
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  new DataView(out.buffer).setUint32(2 + raw.length, adler32(data));
  return out;
}

// ---------------------------------------------------------------- Encode
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const forms = formsOf(rgba);
  let best: { form: Form; data: Uint8Array; bytes: number } | null = null;
  for (const form of forms) {
    const size = height * (width * form.bpp + 1);
    const overhead = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const choice of form.filters) {
      const data = filterImage(form.samples, width, height, form.bpp, choice, new Uint8Array(size));
      const z = deflateSync(data, SCREEN);
      const bytes = z.length + overhead;
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  if (best === null) throw new Error('no form');
  // Final compression of the winning filtered data. zlib's level and memory
  // level interact oddly on this data (level 9 with memLevel 9 can lose to
  // level 6 with memLevel 8), so try a few settings and keep the smallest.
  // The custom optimal-parse encoder below replaces this stream whenever it
  // does better; zlib stays as the fallback.
  let finalZ: Buffer | null = null;
  for (const opts of [
    { level: 9, memLevel: 8 },
    { level: 9, memLevel: 9 },
    { level: 6, memLevel: 8 },
  ]) {
    const z = deflateSync(best.data, opts);
    if (finalZ === null || z.length < finalZ.length) finalZ = z;
  }
  let custom: Uint8Array | null = null;
  try {
    custom = optimalDeflate(best.data);
  } catch {
    custom = null;
  }
  if (custom !== null && custom.length < finalZ.length) finalZ = Buffer.from(custom);
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(finalZ)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- Main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (image.width !== W || image.height !== H) throw new Error(`${id}: not ${W}x${H}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(image.rgba, image.width, image.height));
}
