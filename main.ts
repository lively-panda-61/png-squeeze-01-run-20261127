// png-squeeze-01 entry: a lossless PNG re-compressor for 1280x720 screenshots.
// Written from scratch in this session (Node 22 erasable TS: plain JavaScript in a
// .ts file, stdlib only, no dependencies). Pipeline per image:
//   decode input PNG -> analyse (palette / grey / tRNS-key forms) -> screen every
//   form + filter choice with zlib level 6 -> re-encode the winner's filtered data
//   with our own optimal-parsing DEFLATE (hash-chain matches + DP + dynamic Huffman).
// Deterministic by construction: every limit is work-based (data size), never the clock.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

export const WIDTH = 1280;
export const HEIGHT = 720;

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// ---- CRC-32 (PNG) and Adler-32 (zlib) ------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

export function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

export function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---- PNG writing -----------------------------------------------------------
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

export function pngOf(chunks) {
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

export function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---- PNG decoding (any accepted colour type, bit depth 8, non-interlaced) --
export function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

const fail = (why) => ({ ok: false, why });

export function decodePng(bytes, expect = null) {
  if (!(bytes instanceof Uint8Array)) return fail('it is not bytes');
  if (bytes.length < SIGNATURE.length || SIGNATURE.some((b, i) => bytes[i] !== b))
    return fail('it does not start with the PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let idatDone = false;
  let ended = false;
  while (at < bytes.length) {
    if (ended) return fail('it holds bytes after IEND');
    if (at + 12 > bytes.length) return fail(`a chunk at byte ${at} is cut short`);
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length)
      return fail(`the chunk at byte ${at} claims ${len} bytes the file does not hold`);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) return fail(`the chunk at byte ${at} has no chunk type`);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len))
      return fail(`the ${type} chunk at byte ${at} fails its CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(type))
      return fail(`it holds a ${type} chunk, and only IHDR, PLTE, tRNS, IDAT, IEND are read`);
    if (header === null && type !== 'IHDR') return fail(`its first chunk is ${type}, not IHDR`);
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (header !== null) return fail('it holds IHDR twice');
      if (len !== 13) return fail('its IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
      if (header.width === 0 || header.height === 0) return fail('its width or height is 0');
      if (expect !== null && (header.width !== expect.width || header.height !== expect.height))
        return fail(`it is ${header.width} x ${header.height}, not ${expect.width} x ${expect.height}`);
      if (header.depth !== 8) return fail(`its bit depth is ${header.depth}, not 8`);
      if (!Object.hasOwn(CHANNELS, header.colourType)) return fail(`its colour type is ${header.colourType}`);
      if (header.compression !== 0 || header.filter !== 0) return fail('its compression or filter method is not 0');
      if (header.interlace !== 0) return fail('it is interlaced');
    } else if (type === 'PLTE') {
      if (palette !== null) return fail('it holds PLTE twice');
      if (header.colourType !== 3) return fail('it holds PLTE with a non-palette colour type');
      if (idat.length > 0) return fail('its PLTE follows IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) return fail('its PLTE is not 1 to 256 entries');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) return fail('it holds tRNS twice');
      if (idat.length > 0) return fail('its tRNS follows IDAT');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null) return fail('its tRNS comes before PLTE');
        if (len > palette.length / 3) return fail('its tRNS holds more entries than its palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return fail('its tRNS is the wrong size');
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return fail('its tRNS names a sample over 255');
      } else return fail(`it holds tRNS with colour type ${ct}`);
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) return fail('its IDAT chunks are not in a row');
      if (header.colourType === 3 && palette === null) return fail('its IDAT comes before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) return fail('its IEND is not empty');
      ended = true;
    }
  }
  if (!ended) return fail('it has no IEND');
  if (idat.length === 0) return fail('it has no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (err) {
    return fail(`its IDAT data is not one whole zlib stream (${String(err && err.message).split('\n')[0]})`);
  }
  if (raw.length !== expected) return fail(`its IDAT inflates to ${raw.length} bytes, not ${expected}`);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return fail(`row ${y} has filter type ${ft}`);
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
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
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
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return fail(`pixel ${i} names palette entry ${e} of ${entries}`);
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, colourType, rgba };
}

// ---- PNG row filters -------------------------------------------------------
export function filterRow(type, cur, prev, bpp, out) {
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

export function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---- Image analysis and colour-type forms ----------------------------------
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/** {opaque, grey, colours} — colours is null when more than 256 distinct RGBA values. */
export function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS instead
 * of an alpha channel: every pixel opaque or that exact value at alpha 0, and no
 * opaque pixel of the same value. Null when there is none.
 */
export function transparentKey(rgba, grey) {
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

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

const FILTERS = {
  palette: [0],
  paletteByLuminance: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'entropy', 'brute', 'viterbi'],
};

/** Every lossless form the image can take, each with the filter choices to try. */
export function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', FILTERS.palette], ['luminance', FILTERS.paletteByLuminance]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

// ---- Filtered rows ----------------------------------------------------------
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

/**
 * The raw data of `samples` (height rows of width x bpp), each row behind its
 * filter byte, by `choice`: a fixed filter (0-4) for every row, or 'minsum'
 * (least signed-sum), 'pairs' (fewest distinct byte pairs), or 'brute' (each
 * filter compressed by zlib level 4 after the 32 KiB written before it).
 */
/** Shannon entropy (bits) of a row's bytes: a cheap compressibility proxy. */
function entropyOf(row) {
  const count = new Uint32Array(256);
  for (let i = 0; i < row.length; i++) count[row[i]]++;
  let h = 0;
  const n = row.length;
  for (let s = 0; s < 256; s++) {
    const c = count[s];
    if (c > 0) { const p = c / n; h -= p * Math.log2(p); }
  }
  return h * n;
}

/**
 * Viterbi filter choice: dynamic programming over rows, where the state is
 * the previous row's filter and the cost of a row's filter is its zlib size
 * against the previous row (filtered with the previous filter) as the
 * dictionary. A greedy per-row choice ignores that a row's filter also
 * shapes the dictionary the next rows compress against; the DP accounts
 * for that cross-row effect.
 */
function filteredViterbi(samples, width, height, bpp, raw) {
  const stride = width * bpp;
  // Filtered rows for every filter, kept for the previous row only.
  const prevRows = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  const curRows = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) { prevRows[t][0] = t; curRows[t][0] = t; }
  const dp = new Float64Array(5).fill(0);
  const back = new Uint8Array(height * 5);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, curRows[t].subarray(1));
    if (y === 0) {
      for (let t = 0; t < 5; t++) {
        dp[t] = deflateSync(curRows[t], { level: BRUTE_LEVEL, memLevel: 9 }).length;
        back[t] = 0;
      }
    } else {
      const ndp = new Float64Array(5).fill(Infinity);
      for (let t = 0; t < 5; t++) {
        for (let g = 0; g < 5; g++) {
          const c = dp[g] + deflateSync(curRows[t], { level: BRUTE_LEVEL, memLevel: 9, dictionary: prevRows[g] }).length;
          if (c < ndp[t]) { ndp[t] = c; back[y * 5 + t] = g; }
        }
      }
      dp.set(ndp);
    }
    for (let t = 0; t < 5; t++) prevRows[t].set(curRows[t]);
  }
  // Backtrack the best filter sequence.
  let best = 0;
  for (let t = 1; t < 5; t++) if (dp[t] < dp[best]) best = t;
  const choice = new Uint8Array(height);
  for (let y = height - 1; y >= 0; y--) { choice[y] = best; best = back[y * 5 + best]; }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    raw[at] = choice[y];
    filterRow(choice[y], cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

export function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  if (choice === 'viterbi') return filteredViterbi(samples, width, height, bpp, raw);
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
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
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else if (choice === 'entropy') cost = entropyOf(trial[t].subarray(1));
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const SCREEN = { level: 6, memLevel: 8 };
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** Screen every form + filter choice with zlib level 6; return the smallest. */
export function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const bytes = deflateSync(data, SCREEN).length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else spare = data;
    }
  }
  return best;
}

// ---- DEFLATE: optimal-parsing encoder (zopfli-style, written from scratch) --
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM = new Uint16Array(259);
const LEN_EBITS = new Uint8Array(259);
const LEN_EVAL = new Uint16Array(259);
for (let i = 0; i < 29; i++) {
  const next = i === 28 ? 259 : LEN_BASE[i + 1];
  for (let l = LEN_BASE[i]; l < next; l++) { LEN_SYM[l] = 257 + i; LEN_EBITS[l] = LEN_EXTRA[i]; LEN_EVAL[l] = l - LEN_BASE[i]; }
}
const DIST_SYM = new Uint16Array(32769);
const DIST_EBITS = new Uint8Array(32769);
const DIST_EVAL = new Uint16Array(32769);
for (let i = 0; i < 30; i++) {
  const next = i === 29 ? 32769 : DIST_BASE[i + 1];
  for (let d = DIST_BASE[i]; d < next; d++) { DIST_SYM[d] = i; DIST_EBITS[d] = DIST_EXTRA[i]; DIST_EVAL[d] = d - DIST_BASE[i]; }
}
// Length-code range maxima: inside one range the length code costs the same, so
// relaxing the range maximum (plus the match's own length) covers the DP choice.
const BOUND = [3, 4, 5, 6, 7, 8, 10, 12, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];
const BOUND_FLAG = new Uint8Array(259);
for (const b of BOUND) BOUND_FLAG[b] = 1;

const FIXED_LITLEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LITLEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LITLEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LITLEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LITLEN[i] = 8;
const FIXED_DIST = new Uint8Array(30).fill(5);

// ---- Huffman: length-limited code lengths from frequencies ------------------
function buildTreeLengths(freq, syms) {
  const n = freq.length;
  const weights = new Float64Array(n + syms.length + 1);
  const left = new Int32Array(n + syms.length + 1);
  const right = new Int32Array(n + syms.length + 1);
  const heap = [];
  const less = (a, b) => weights[a] < weights[b];
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (less(heap[p], heap[i])) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  for (const s of syms) { weights[s] = freq[s]; left[s] = -1; right[s] = -1; push(s); }
  let next = n;
  while (heap.length > 1) {
    const a = pop(), b = pop();
    weights[next] = weights[a] + weights[b];
    left[next] = a; right[next] = b;
    push(next);
    next++;
  }
  const root = heap[0];
  const lengths = new Uint8Array(n);
  const stack = [[root, 0]];
  while (stack.length) {
    const [node, d] = stack.pop();
    if (node < n) { if (freq[node] > 0) lengths[node] = d; }
    else { stack.push([left[node], d + 1]); stack.push([right[node], d + 1]); }
  }
  return lengths;
}

/** Length-limited Huffman code lengths (maxLen bits) for `freqs` (Uint32Array). */
export function huffmanLengths(freqs, maxLen) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  let total = 0;
  for (let i = 0; i < n; i++) if (freqs[i] > 0) { syms.push(i); total += freqs[i]; }
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    lengths[syms[0] === 0 ? 1 : 0] = 1;
    return lengths;
  }
  // Rare symbols get a frequency floor so the tree depth fits maxLen; the floor
  // doubles until it does (all-equal frequencies cap the depth at ~log2(count)).
  let floor = Math.max(1, total >>> 13);
  for (;;) {
    const f = new Float64Array(n);
    for (const s of syms) f[s] = Math.max(freqs[s], floor);
    const lens = buildTreeLengths(f, syms);
    let max = 0;
    for (const s of syms) if (lens[s] > max) max = lens[s];
    if (max <= maxLen) return lens;
    floor *= 2;
    if (floor > total) {
      const fe = new Float64Array(n);
      for (const s of syms) fe[s] = 1;
      return buildTreeLengths(fe, syms);
    }
  }
}

/** Canonical Huffman codes from lengths; codes are stored bit-reversed for LSB-first output. */
export function assignCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Uint16Array(maxLen + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Uint16Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (!l) continue;
    let c = nextCode[l]++;
    let rev = 0;
    for (let i = 0; i < l; i++) { rev = (rev << 1) | ((c >> i) & 1); }
    codes[s] = rev;
  }
  return codes;
}

// ---- Bit writer (LSB-first; Huffman codes pre-reversed) ----------------------
class BitWriter {
  constructor() { this.out = []; this.bitbuf = 0; this.bitcnt = 0; }
  writeBits(v, n) {
    this.bitbuf |= (v & ((1 << n) - 1)) << this.bitcnt;
    this.bitcnt += n;
    while (this.bitcnt >= 8) { this.out.push(this.bitbuf & 0xff); this.bitbuf >>>= 8; this.bitcnt -= 8; }
  }
  writeCode(revCode, len) { this.writeBits(revCode, len); }
  save() { return { len: this.out.length, bitbuf: this.bitbuf, bitcnt: this.bitcnt }; }
  restore(s) { this.out.length = s.len; this.bitbuf = s.bitbuf; this.bitcnt = s.bitcnt; }
  byteLength() { return this.out.length + (this.bitcnt > 0 ? 1 : 0); }
  finish() {
    if (this.bitcnt > 0) { this.out.push(this.bitbuf & 0xff); this.bitbuf = 0; this.bitcnt = 0; }
    return Uint8Array.from(this.out);
  }
}

// ---- Match finding -----------------------------------------------------------
const HASH_SIZE = 32768;
const HASH_MASK = HASH_SIZE - 1;
const hash3 = (d, i) => (((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & HASH_MASK);

/**
 * The best (longest, ties to the smallest distance) match at every position,
 * computed once in a single forward pass with hash chains. Also returns the
 * run length of identical bytes starting at each position.
 */
/**
 * Walk one hash chain from `node`, tracking the longest match, the longest
 * near match (distance <= 64, cheap in the DP) and, when `trackMid` is set,
 * the longest mid match (65 <= distance <= 2048: a repeat a few rows up at
 * an arbitrary offset, which neither the near slot nor the stride slot
 * reaches). Returns [bestLen, bestDist, nearLen, nearDist, midLen, midDist].
 */
function walkChain(data, p, maxLen, node, prevArr, budget, bestLen, bestDist, nearLen, nearDist, midLen, midDist, trackMid) {
  const n = data.length;
  let chain = 0;
  while (node >= 0 && chain < budget) {
    const dist = p - node;
    if (dist > 32768) break;
    chain++;
    const canBeatLongest = bestLen < maxLen && data[node + bestLen] === data[p + bestLen];
    const canBeatNear = dist <= 64 && nearLen < maxLen && data[node + nearLen] === data[p + nearLen];
    const canBeatMid = trackMid && dist > 64 && dist <= 2048 && midLen < maxLen && data[node + midLen] === data[p + midLen];
    if (canBeatLongest || canBeatNear || canBeatMid) {
      if (data[node] === data[p] && data[node + 1] === data[p + 1] && data[node + 2] === data[p + 2]) {
        let len = 3;
        const lim = Math.min(maxLen, n - p);
        while (len < lim && data[node + len] === data[p + len]) len++;
        if (len > bestLen) {
          bestLen = len; bestDist = dist;
          if (len >= maxLen) break;
        }
        if (dist <= 64 && len > nearLen) { nearLen = len; nearDist = dist; }
        if (trackMid && dist > 64 && dist <= 2048 && len > midLen) { midLen = len; midDist = dist; }
      }
    }
    node = prevArr[node];
  }
  return [bestLen, bestDist, nearLen, nearDist, midLen, midDist];
}

export function findAllMatches(data, maxChain, stride = 0) {
  const n = data.length;
  // The mid slot pays only on small (palette/grey) data: there it is cheap
  // and wins up to ~4 points per instance, while on big RGBA data it costs
  // seconds of chain walking for under 2 points total, so it is tracked
  // only below the same 2.5 MB size threshold the chain depth uses.
  const trackMid = n <= 2500000;
  // Four match slots per position: 0 = longest, 1 = longest near (dist <= 64),
  // 2 = aligned row repeat (stride multiple), 3 = longest mid (65 <= dist <= 2048).
  // A slot holds len 0 when unused.
  const mLen = new Uint16Array(n);
  const mDist = new Uint32Array(n);
  const mLen2 = new Uint16Array(n);
  const mDist2 = new Uint32Array(n);
  const mLen3 = new Uint16Array(n);
  const mDist3 = new Uint32Array(n);
  const mLen4 = new Uint16Array(n);
  const mDist4 = new Uint32Array(n);
  const runLen = new Uint32Array(n);
  if (n > 0) {
    runLen[n - 1] = 1;
    for (let i = n - 2; i >= 0; i--) runLen[i] = data[i] === data[i + 1] ? runLen[i + 1] + 1 : 1;
  }
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  // A second chain holding run starts only: in run-heavy data the plain chain
  // drowns in positions inside one run, so far-back repeats (a previous row)
  // sit thousands of links deep; the run-start chain reaches them in a few hops.
  const headS = new Int32Array(HASH_SIZE).fill(-1);
  const prevS = new Int32Array(n);
  for (let p = 0; p < n; p++) {
    const maxLen = Math.min(258, n - p);
    if (maxLen >= 3) {
      let bestLen = 0, bestDist = 0, nearLen = 0, nearDist = 0, midLen = 0, midDist = 0, strideLen = 0, strideDist = 0;
      // A dist-1 run match at p copies data[p-1] first, so it is only valid
      // when data[p] === data[p-1], and its length is one less than the run
      // starting at p-1 (it must cover data[p-1 .. p+L-2] == data[p .. p+L-1]).
      if (p >= 1 && data[p] === data[p - 1]) {
        const run = runLen[p - 1] - 1;
        if (run >= 3) { bestLen = Math.min(run, maxLen); bestDist = 1; nearLen = bestLen; nearDist = 1; }
      }
      // Only skip the chain walk when the run already reaches the maximum
      // length: a shorter run can still lose to a longer repeat elsewhere.
      if (bestLen < maxLen) {
        const h = hash3(data, p);
        // Phase 1: the most recent positions (immediate repeats, short-run interiors).
        const first = maxChain < 8 ? maxChain : 8;
        [bestLen, bestDist, nearLen, nearDist, midLen, midDist] = walkChain(data, p, maxLen, head[h], prev, first, bestLen, bestDist, nearLen, nearDist, midLen, midDist, trackMid);
        // Phase 2: run starts only (far-back repeats without the run flood).
        // The mid slot only keeps Phase 2 alive when it is actually tracked.
        if ((bestLen < maxLen || nearLen < maxLen || (trackMid && midLen < maxLen)) && maxChain > first) {
          [bestLen, bestDist, nearLen, nearDist, midLen, midDist] = walkChain(data, p, maxLen, headS[h], prevS, maxChain - first, bestLen, bestDist, nearLen, nearDist, midLen, midDist, trackMid);
        }
        // Phase 3: aligned repeats one row (or more) above. Filtered rows all
        // share one stride, so a repeat of the row above sits at a multiple
        // of it; checking those distances directly reaches it without
        // walking a hash chain flooded by the row's own runs.
        if (stride > 0 && bestLen < 192 && bestLen < maxLen) {
          const maxK = Math.min((32768 / stride) | 0, (p / stride) | 0);
          for (let k = 1; k <= maxK; k++) {
            const cand = p - k * stride;
            if (strideLen < maxLen && data[cand + strideLen] === data[p + strideLen]) {
              let len = 0;
              const lim = Math.min(maxLen, n - p);
              while (len < lim && data[cand + len] === data[p + len]) len++;
              if (len > strideLen) { strideLen = len; strideDist = k * stride; }
              if (len > bestLen) {
                bestLen = len; bestDist = k * stride;
                if (len >= maxLen) break;
              }
            }
          }
        }
      }
      if (bestLen >= 3) { mLen[p] = bestLen; mDist[p] = bestDist; }
      if (nearLen >= 3 && !(nearLen === bestLen && nearDist === bestDist)) { mLen2[p] = nearLen; mDist2[p] = nearDist; }
      if (strideLen >= 3 && !(strideLen === bestLen && strideDist === bestDist) && !(strideLen === nearLen && strideDist === nearDist)) { mLen3[p] = strideLen; mDist3[p] = strideDist; }
      if (midLen >= 3 && !(midLen === bestLen && midDist === bestDist) && !(midLen === nearLen && midDist === nearDist) && !(midLen === strideLen && midDist === strideDist)) { mLen4[p] = midLen; mDist4[p] = midDist; }
    }
    if (p + 2 < n) {
      const h = hash3(data, p);
      prev[p] = head[h];
      head[h] = p;
      if (p === 0 || data[p - 1] !== data[p]) { prevS[p] = headS[h]; headS[h] = p; }
    }
  }
  return { mLen, mDist, mLen2, mDist2, mLen3, mDist3, mLen4, mDist4 };
}

// ---- Optimal parse (DP) -------------------------------------------------------
function costModel(litLengths, distLengths) {
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLengths[s] > 0 ? litLengths[s] : 15;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litCost[LEN_SYM[l]] + LEN_EBITS[l];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = (distLengths[DIST_SYM[d]] > 0 ? distLengths[DIST_SYM[d]] : 15) + DIST_EBITS[d];
  return { litCost, lenCost, distCost };
}

/** Initial cost model for a block: literal costs from the block's byte histogram
 * (log estimate), length/dist costs from the fixed code. A fixed-cost start
 * badly misprices frequent literals (a palette 0 costs 8 bits fixed, ~1 bit
 * dynamic), which biases the first optimal parse toward matches. */
function initialModel(data, bs, be) {
  const total = be - bs;
  const hist = new Uint32Array(256);
  for (let i = bs; i < be; i++) hist[data[i]]++;
  const litCost = new Float64Array(288);
  for (let s = 0; s < 256; s++) {
    const p = (hist[s] + 1) / (total + 256);
    let c = -Math.log2(p);
    if (c < 1) c = 1; else if (c > 15) c = 15;
    litCost[s] = c;
  }
  for (let s = 256; s < 288; s++) litCost[s] = FIXED_LITLEN[s];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litCost[LEN_SYM[l]] + LEN_EBITS[l];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = 5 + DIST_EBITS[d];
  return { litCost, lenCost, distCost };
}

/** First-pass cost model using pure fixed-Huffman costs (no histogram). */
function fixedModel() {
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = FIXED_LITLEN[s];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litCost[LEN_SYM[l]] + LEN_EBITS[l];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = 5 + DIST_EBITS[d];
  return { litCost, lenCost, distCost };
}

/** First-pass cost model blending the histogram and fixed literal costs:
 * the pure histogram traps the DP in a literal-heavy local optimum on
 * photo-like data, the pure fixed one overprices skewed literals on RGBA. */
function blendModel(data, bs, be) {
  const total = be - bs;
  const hist = new Uint32Array(256);
  for (let i = bs; i < be; i++) hist[data[i]]++;
  const litCost = new Float64Array(288);
  for (let s = 0; s < 256; s++) {
    const p = (hist[s] + 1) / (total + 256);
    let c = -Math.log2(p);
    if (c < 1) c = 1; else if (c > 15) c = 15;
    litCost[s] = (c + FIXED_LITLEN[s]) / 2;
  }
  for (let s = 256; s < 288; s++) litCost[s] = FIXED_LITLEN[s];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litCost[LEN_SYM[l]] + LEN_EBITS[l];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = 5 + DIST_EBITS[d];
  return { litCost, lenCost, distCost };
}
/** Cheapest path over one block [bs, be) under the given cost model. Each
 * position offers up to four matches (longest, longest near, stride repeat,
 * longest mid); for a boundary length the cheapest distance among matches
 * reaching it wins. */
function optimalParse(data, m, bs, be, model, fullCap = 0) {
  const n = be - bs;
  const costs = new Float64Array(n + 1);
  costs.fill(Infinity);
  costs[0] = 0;
  const lens = new Uint16Array(n + 1);
  const dists = new Uint32Array(n + 1);
  const { litCost, lenCost, distCost } = model;
  const { mLen, mDist, mLen2, mDist2, mLen3, mDist3, mLen4, mDist4 } = m;
  for (let i = 0; i < n; i++) {
    const ci = costs[i];
    if (ci === Infinity) continue;
    const p = bs + i;
    const lit = ci + litCost[data[p]];
    if (lit < costs[i + 1]) { costs[i + 1] = lit; lens[i + 1] = 0; }
    const l0 = mLen[p], d0 = mDist[p];
    const l1 = mLen2[p], d1 = mDist2[p];
    const l2 = mLen3[p], d2 = mDist3[p];
    const l3 = mLen4[p], d3 = mDist4[p];
    const maxL0 = l0 < be - p ? l0 : be - p;
    const maxL1 = l1 < be - p ? l1 : be - p;
    const maxL2 = l2 < be - p ? l2 : be - p;
    const maxL3 = l3 < be - p ? l3 : be - p;
    const maxL = Math.max(maxL0, maxL1, maxL2, maxL3);
    if (maxL < 3) continue;
    for (let k = 0; k < BOUND.length; k++) {
      const b = BOUND[k];
      if (b > maxL) break;
      let bd = Infinity, bdist = 0;
      if (l0 >= b) { const c = distCost[d0]; if (c < bd) { bd = c; bdist = d0; } }
      if (l1 >= b) { const c = distCost[d1]; if (c < bd) { bd = c; bdist = d1; } }
      if (l2 >= b) { const c = distCost[d2]; if (c < bd) { bd = c; bdist = d2; } }
      if (l3 >= b) { const c = distCost[d3]; if (c < bd) { bd = c; bdist = d3; } }
      if (bd < Infinity) {
        const c = ci + bd + lenCost[b];
        if (c < costs[i + b]) { costs[i + b] = c; lens[i + b] = b; dists[i + b] = bdist; }
      }
    }
    // Full-length relaxation for short matches: every length up to fullCap
    // (not only length-code boundaries), each with the cheapest distance
    // among matches reaching it. Short matches dominate photo-like data.
    if (fullCap > 0) {
      const cap = Math.min(maxL, fullCap);
      for (let l = 3; l <= cap; l++) {
        if (BOUND_FLAG[l]) continue;
        let bd = Infinity, bdist = 0;
        if (l0 >= l) { const c = distCost[d0]; if (c < bd) { bd = c; bdist = d0; } }
        if (l1 >= l) { const c = distCost[d1]; if (c < bd) { bd = c; bdist = d1; } }
        if (l2 >= l) { const c = distCost[d2]; if (c < bd) { bd = c; bdist = d2; } }
        if (l3 >= l) { const c = distCost[d3]; if (c < bd) { bd = c; bdist = d3; } }
        if (bd < Infinity) {
          const c = ci + bd + lenCost[l];
          if (c < costs[i + l]) { costs[i + l] = c; lens[i + l] = l; dists[i + l] = bdist; }
        }
      }
    }
    // Each match's own length (when it is not a boundary length).
    if (maxL0 >= 3 && !BOUND_FLAG[maxL0]) {
      const c = ci + distCost[d0] + lenCost[maxL0];
      if (c < costs[i + maxL0]) { costs[i + maxL0] = c; lens[i + maxL0] = maxL0; dists[i + maxL0] = d0; }
    }
    if (maxL1 >= 3 && !BOUND_FLAG[maxL1]) {
      const c = ci + distCost[d1] + lenCost[maxL1];
      if (c < costs[i + maxL1]) { costs[i + maxL1] = c; lens[i + maxL1] = maxL1; dists[i + maxL1] = d1; }
    }
    if (maxL2 >= 3 && !BOUND_FLAG[maxL2]) {
      const c = ci + distCost[d2] + lenCost[maxL2];
      if (c < costs[i + maxL2]) { costs[i + maxL2] = c; lens[i + maxL2] = maxL2; dists[i + maxL2] = d2; }
    }
    if (maxL3 >= 3 && !BOUND_FLAG[maxL3]) {
      const c = ci + distCost[d3] + lenCost[maxL3];
      if (c < costs[i + maxL3]) { costs[i + maxL3] = c; lens[i + maxL3] = maxL3; dists[i + maxL3] = d3; }
    }
  }
  return { lens, dists };
}

/** Walk a parsed path back into per-start-position ops + symbol frequencies. */
function traceToPath(parse, data, bs, be) {
  const n = be - bs;
  const plen = new Uint16Array(n);
  const pdist = new Uint32Array(n);
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let i = n;
  while (i > 0) {
    const l = parse.lens[i];
    if (l === 0) {
      litFreq[data[bs + i - 1]]++;
      i -= 1;
    } else {
      const d = parse.dists[i];
      plen[i - l] = l;
      pdist[i - l] = d;
      litFreq[LEN_SYM[l]]++;
      distFreq[DIST_SYM[d]]++;
      i -= l;
    }
  }
  litFreq[256]++;
  return { plen, pdist, litFreq, distFreq };
}

// ---- Block encoding ------------------------------------------------------------
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function writeDynamicHeader(bw, litLengths, distLengths) {
  let hlit = 288;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  const all = new Uint8Array(hlit + hdist);
  all.set(litLengths.subarray(0, hlit), 0);
  all.set(distLengths.subarray(0, hdist), hlit);
  // RLE the code lengths into (symbol, extraBits, extraValue) triples.
  const seq = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) { const take = Math.min(left, 138); seq.push([18, 7, take - 11]); left -= take; }
      if (left >= 3) { seq.push([17, 3, left - 3]); left = 0; }
      while (left > 0) { seq.push([0, 0, 0]); left--; }
    } else {
      seq.push([v, 0, 0]);
      let left = run - 1;
      while (left >= 3) { const take = Math.min(left, 6); seq.push([16, 2, take - 3]); left -= take; }
      while (left > 0) { seq.push([v, 0, 0]); left--; }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of seq) clFreq[s]++;
  const clLengths = huffmanLengths(clFreq, 7);
  const clCodes = assignCodes(clLengths);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.writeBits(clLengths[CL_ORDER[k]], 3);
  for (const [s, eb, ev] of seq) {
    bw.writeCode(clCodes[s], clLengths[s]);
    if (eb) bw.writeBits(ev, eb);
  }
}

function writeSymbols(bw, data, bs, be, plen, pdist, litLengths, distLengths) {
  const litCodes = assignCodes(litLengths);
  const distCodes = assignCodes(distLengths);
  const n = be - bs;
  for (let i = 0; i < n;) {
    const l = plen[i];
    if (l === 0) {
      const b = data[bs + i];
      bw.writeCode(litCodes[b], litLengths[b]);
      i += 1;
    } else {
      const sym = LEN_SYM[l];
      bw.writeCode(litCodes[sym], litLengths[sym]);
      bw.writeBits(LEN_EVAL[l], LEN_EBITS[l]);
      const d = pdist[i];
      const dsym = DIST_SYM[d];
      bw.writeCode(distCodes[dsym], distLengths[dsym]);
      bw.writeBits(DIST_EVAL[d], DIST_EBITS[d]);
      i += l;
    }
  }
  bw.writeCode(litCodes[256], litLengths[256]);
}

function writeBlock(bw, bfinal, data, bs, be, path, useDynamic, finLitLen, finDistLen) {
  bw.writeBits(bfinal, 1);
  if (!useDynamic) {
    bw.writeBits(1, 2);
    writeSymbols(bw, data, bs, be, path.plen, path.pdist, FIXED_LITLEN, FIXED_DIST);
  } else {
    bw.writeBits(2, 2);
    const litLen = finLitLen.slice();
    const distLen = finDistLen.slice();
    if (distLen.every((x) => x === 0)) distLen[0] = 1;
    writeDynamicHeader(bw, litLen, distLen);
    writeSymbols(bw, data, bs, be, path.plen, path.pdist, litLen, distLen);
  }
}

/** A zlib stream of `raw` in stored (uncompressed) deflate blocks. */
export function storedZlib(raw) {
  const blocks = Math.max(1, Math.ceil(raw.length / 65535));
  const out = new Uint8Array(2 + raw.length + 5 * blocks + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let at = 2;
  for (let k = 0; k < blocks; k++) {
    const from = k * 65535;
    const len = Math.min(65535, raw.length - from);
    out[at] = k === blocks - 1 ? 1 : 0;
    out[at + 1] = len & 0xff;
    out[at + 2] = len >>> 8;
    out[at + 3] = ~len & 0xff;
    out[at + 4] = (~len >>> 8) & 0xff;
    out.set(raw.subarray(from, from + len), at + 5);
    at += 5 + len;
  }
  new DataView(out.buffer).setUint32(at, adler32(raw));
  return out;
}

const BLOCK = 131072;

/**
 * Optimal-parsing DEFLATE of `data`, returned as a zlib stream. Two DP passes
 * per block (fixed costs, then dynamic costs refined from the first path);
 * each block is written both ways and the smaller kept. Falls back to stored
 * blocks when compression would not pay. `maxChain` bounds match search.
 */
/** The best split point of one dynamic block, by estimated coded bits.
 * Walks the winning parse once, snapshotting cumulative symbol frequencies
 * at 7 grid points (symbol-aligned). For each candidate the two halves get
 * their own Huffman tables; the split pays when the symbol distribution
 * shifts inside the block (a photo region giving way to flat UI, say).
 * Each half ends with its own end-of-block symbol. Returns null when no
 * candidate beats the single block by a real margin. */
function bestSplitPoint(data, bs, be, path, litLen, distLen) {
  const n = be - bs;
  if (n < 32768) return null;
  const { plen, pdist, litFreq: fullLit, distFreq: fullDist } = path;
  const GRID = 7;
  const snaps = [];
  let litF = new Uint32Array(288);
  let distF = new Uint32Array(30);
  let nextGrid = 1;
  let i = 0;
  while (i < n) {
    const l = plen[i];
    if (l === 0) { litF[data[bs + i]]++; i += 1; }
    else { litF[LEN_SYM[l]]++; distF[DIST_SYM[pdist[i]]]++; i += l; }
    while (nextGrid <= GRID && i >= (n * nextGrid) / (GRID + 1)) {
      snaps.push({ at: i, lit: litF.slice(), dist: distF.slice() });
      nextGrid++;
    }
  }
  const codedBits = (lf, df, ll, dl) => {
    let b = 0;
    for (let s = 0; s < 288; s++) if (lf[s]) b += lf[s] * ll[s];
    for (let s = 0; s < 30; s++) if (df[s]) b += df[s] * dl[s];
    return b;
  };
  const singleBits = codedBits(fullLit, fullDist, litLen, distLen);
  // A dynamic header runs roughly 400 bits; a split pays a second one.
  const HEADER_EST = 400;
  let best = null, bestGain = 64;
  for (const s of snaps) {
    const lit2 = new Uint32Array(288), dist2 = new Uint32Array(30);
    for (let k = 0; k < 288; k++) lit2[k] = fullLit[k] - s.lit[k];
    for (let k = 0; k < 30; k++) dist2[k] = fullDist[k] - s.dist[k];
    // Each half ends with its own end-of-block symbol: the first half's
    // snapshot never counted one, the second half inherits the block's.
    const lit1 = s.lit.slice();
    lit1[256] = 1;
    const ll1 = huffmanLengths(lit1, 15), dl1 = huffmanLengths(s.dist, 15);
    const ll2 = huffmanLengths(lit2, 15), dl2 = huffmanLengths(dist2, 15);
    const bits = codedBits(lit1, s.dist, ll1, dl1) + codedBits(lit2, dist2, ll2, dl2) + HEADER_EST;
    const gain = singleBits - bits;
    if (gain > bestGain) { bestGain = gain; best = { at: s.at, ll1, dl1, ll2, dl2 }; }
  }
  return best;
}

/** Write one dynamic block, splitting it in two when a split is really
 * smaller. The split is chosen by estimated bits and confirmed by actually
 * writing both variants; the single block is kept unless the split wins. */
function writeSplitOrSingle(bw, bfinal, data, bs, be, path, litLen, distLen) {
  const split = bestSplitPoint(data, bs, be, path, litLen, distLen);
  const save = bw.save();
  writeBlock(bw, bfinal, data, bs, be, path, true, litLen, distLen);
  const singleBytes = bw.byteLength();
  if (!split) return singleBytes;
  bw.restore(save);
  const s = split.at;
  const sub1 = { plen: path.plen.subarray(0, s), pdist: path.pdist.subarray(0, s) };
  const sub2 = { plen: path.plen.subarray(s), pdist: path.pdist.subarray(s) };
  writeBlock(bw, 0, data, bs, bs + s, sub1, true, split.ll1, split.dl1);
  writeBlock(bw, bfinal, data, bs + s, be, sub2, true, split.ll2, split.dl2);
  const splitBytes = bw.byteLength();
  if (splitBytes < singleBytes) return splitBytes;
  bw.restore(save);
  writeBlock(bw, bfinal, data, bs, be, path, true, litLen, distLen);
  return bw.byteLength();
}

export function deflateOptimal(data, maxChain = 32, stride = 0, block = BLOCK, passes = 2, fullCap = 0, firstModel = 'hist') {
  if (data.length === 0) return storedZlib(data);
  const m = findAllMatches(data, maxChain, stride);
  const bw = new BitWriter();
  for (let bs = 0; bs < data.length; bs += block) {
    const be = Math.min(data.length, bs + block);
    const bfinal = be === data.length ? 1 : 0;
    // First pass: try both the histogram and the fixed first model, and keep
    // the parse whose dynamic block is actually smaller. The two models land
    // in different local optima (literal-heavy vs match-heavy), and which one
    // wins depends on the image, so measure it instead of guessing.
    let path1, dynLitLen1, dynDistLen1;
    if (firstModel === 'dual') {
      const p1a = optimalParse(data, m, bs, be, initialModel(data, bs, be), fullCap);
      const pa = traceToPath(p1a, data, bs, be);
      const la = huffmanLengths(pa.litFreq, 15);
      const da = huffmanLengths(pa.distFreq, 15);
      const p1b = optimalParse(data, m, bs, be, fixedModel(), fullCap);
      const pb = traceToPath(p1b, data, bs, be);
      const lb = huffmanLengths(pb.litFreq, 15);
      const db = huffmanLengths(pb.distFreq, 15);
      const save0 = bw.save();
      writeBlock(bw, bfinal, data, bs, be, pa, true, la, da);
      const bytesA = bw.byteLength();
      bw.restore(save0);
      writeBlock(bw, bfinal, data, bs, be, pb, true, lb, db);
      const bytesB = bw.byteLength();
      bw.restore(save0);
      if (bytesA <= bytesB) { path1 = pa; dynLitLen1 = la; dynDistLen1 = da; }
      else { path1 = pb; dynLitLen1 = lb; dynDistLen1 = db; }
    } else {
      const first = firstModel === 'fixed' ? fixedModel() : firstModel === 'blend' ? blendModel(data, bs, be) : initialModel(data, bs, be);
      const p1 = optimalParse(data, m, bs, be, first, fullCap);
      path1 = traceToPath(p1, data, bs, be);
      dynLitLen1 = huffmanLengths(path1.litFreq, 15);
      dynDistLen1 = huffmanLengths(path1.distFreq, 15);
    }
    const dynModel = costModel(dynLitLen1, dynDistLen1);
    const p2 = optimalParse(data, m, bs, be, dynModel, fullCap);
    const path2 = traceToPath(p2, data, bs, be);
    const finLitLen = huffmanLengths(path2.litFreq, 15);
    const finDistLen = huffmanLengths(path2.distFreq, 15);
    let path3 = null, finLitLen3 = null, finDistLen3 = null;
    if (passes >= 3) {
      const dynModel2 = costModel(finLitLen, finDistLen);
      const p3 = optimalParse(data, m, bs, be, dynModel2, fullCap);
      path3 = traceToPath(p3, data, bs, be);
      finLitLen3 = huffmanLengths(path3.litFreq, 15);
      finDistLen3 = huffmanLengths(path3.distFreq, 15);
    }
    // Candidates per block; keep the smallest actually written.
    const save = bw.save();
    writeBlock(bw, bfinal, data, bs, be, path1, false, finLitLen, finDistLen);
    let bestBytes = bw.byteLength();
    let best = 0;
    bw.restore(save);
    writeBlock(bw, bfinal, data, bs, be, path1, true, dynLitLen1, dynDistLen1);
    const dyn1Bytes = bw.byteLength();
    if (dyn1Bytes < bestBytes) { bestBytes = dyn1Bytes; best = 1; }
    bw.restore(save);
    writeBlock(bw, bfinal, data, bs, be, path2, true, finLitLen, finDistLen);
    const dyn2Bytes = bw.byteLength();
    if (dyn2Bytes < bestBytes) { bestBytes = dyn2Bytes; best = 2; }
    if (path3 !== null) {
      bw.restore(save);
      writeBlock(bw, bfinal, data, bs, be, path3, true, finLitLen3, finDistLen3);
      const dyn3Bytes = bw.byteLength();
      if (dyn3Bytes < bestBytes) { bestBytes = dyn3Bytes; best = 3; }
    }
    bw.restore(save);
    if (best === 0) writeBlock(bw, bfinal, data, bs, be, path1, false, finLitLen, finDistLen);
    else if (best === 1) writeSplitOrSingle(bw, bfinal, data, bs, be, path1, dynLitLen1, dynDistLen1);
    else if (best === 2) writeSplitOrSingle(bw, bfinal, data, bs, be, path2, finLitLen, finDistLen);
    else writeSplitOrSingle(bw, bfinal, data, bs, be, path3, finLitLen3, finDistLen3);
  }
  const stream = bw.finish();
  const out = new Uint8Array(stream.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(stream, 2);
  new DataView(out.buffer).setUint32(out.length - 4, adler32(data));
  const stored = storedZlib(data);
  return out.length < stored.length ? out : stored;
}

// ---- Whole-image encoding ----------------------------------------------------
/** The PNG of an RGBA image: best screened form, optimal-parsing deflate. */
export function encodePng(rgba, width, height) {
  const win = screen(rgba, width, height);
  // Match-search effort scales with data size (work-based, deterministic):
  // small (palette/grey) data affords a deep chain, big RGBA data a shorter one.
  const maxChain = win.data.length > 2500000 ? 256 : 128;
  const stride = width * win.form.bpp + 1;
  // Three DP passes (the cost model converges like zopfli's iterations).
  // Dual first model: histogram and fixed are tried per block and the
  // actually-smaller parse wins (they land in different local optima).
  let idat = deflateOptimal(win.data, maxChain, stride, BLOCK, 3, 0, 'dual');
  // Safety net: zlib level 9 (single memLevel) in case the optimal parse
  // ever loses on a degenerate input. It almost never wins.
  const z9 = deflateSync(win.data, { level: 9, memLevel: 8 });
  if (z9.length < idat.length) idat = new Uint8Array(z9.buffer, z9.byteOffset, z9.length);
  const chunks = [['IHDR', ihdrOf(width, height, win.form.colourType)]];
  if (win.form.plte !== null) chunks.push(['PLTE', win.form.plte]);
  if (win.form.trns !== null) chunks.push(['tRNS', win.form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---- Entry point -------------------------------------------------------------
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

export function main() {
  for (const id of readdirSync(INPUT_DIR).sort()) {
    const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
    if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'image.png'), encodePng(image.rgba, image.width, image.height));
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main();
