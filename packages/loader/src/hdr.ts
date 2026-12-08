// Radiance HDR (.hdr, RGBE) images and their preparation as environment
// maps: a prefiltered mip chain for reflections and spherical harmonics for
// diffuse light. Pure functions; nothing here touches the GPU.

/** A floating point image: linear RGB, three floats a pixel, top row first. */
export interface HdrImage {
  width: number;
  height: number;
  data: Float32Array;
}

/** Whether the bytes start as a Radiance HDR file does. */
export function isHdr(bytes: Uint8Array): boolean {
  const magic = String.fromCharCode(...bytes.subarray(0, 10));
  return magic.startsWith('#?RADIANCE') || magic.startsWith('#?RGBE');
}

/** Reads a Radiance HDR (.hdr) file: RGBE pixels, run-length encoded or flat. */
export function parseHdr(bytes: Uint8Array): HdrImage {
  if (!isHdr(bytes)) throw new Error('VRM.js: not a Radiance HDR file');
  let at = 0;
  const line = (): string => {
    let text = '';
    while (at < bytes.length && bytes[at] !== 10) text += String.fromCharCode(bytes[at++]!);
    at++;
    return text;
  };
  let format = '';
  let exposure = 1;
  line();
  for (;;) {
    if (at >= bytes.length) throw new Error('VRM.js: the HDR file ends in its header');
    const text = line().trim();
    if (text === '') break;
    if (text.startsWith('FORMAT=')) format = text.slice(7);
    if (text.startsWith('EXPOSURE=')) exposure *= Number(text.slice(9)) || 1;
  }
  if (format && format !== '32-bit_rle_rgbe') throw new Error(`VRM.js: HDR files in the ${format} format are not supported`);
  const size = /^([-+])Y\s+(\d+)\s+([-+])X\s+(\d+)$/.exec(line().trim());
  if (!size) throw new Error('VRM.js: the HDR file has no (or an unusual) size line');
  const height = Number(size[2]);
  const width = Number(size[4]);
  if (!(width > 0 && height > 0) || width * height > 1 << 28) throw new Error('VRM.js: the HDR file has an impossible size');
  const flipY = size[1] === '+';
  const flipX = size[3] === '-';

  const data = new Float32Array(width * height * 3);
  const row = new Uint8Array(width * 4);
  for (let y = 0; y < height; y++) {
    // New run-length encoding: each scanline starts 2, 2, width (16 bits), then the four channels one after another.
    if (width >= 8 && width < 32768 && bytes[at] === 2 && bytes[at + 1] === 2 && (bytes[at + 2]! << 8) + bytes[at + 3]! === width) {
      at += 4;
      for (let channel = 0; channel < 4; channel++) {
        let x = 0;
        while (x < width) {
          if (at >= bytes.length) throw new Error('VRM.js: the HDR file is cut short');
          let count = bytes[at++]!;
          if (count > 128) {
            count -= 128;
            if (x + count > width) throw new Error('VRM.js: the HDR file is damaged (a run overflows its line)');
            const value = bytes[at++]!;
            while (count-- > 0) row[x++ * 4 + channel] = value;
          } else {
            if (count === 0 || x + count > width) throw new Error('VRM.js: the HDR file is damaged (a run overflows its line)');
            while (count-- > 0) row[x++ * 4 + channel] = bytes[at++]!;
          }
        }
      }
    } else {
      if (at + width * 4 > bytes.length) throw new Error('VRM.js: the HDR file is cut short');
      row.set(bytes.subarray(at, at + width * 4));
      at += width * 4;
    }
    const out = (flipY ? height - 1 - y : y) * width;
    for (let x = 0; x < width; x++) {
      const e = row[x * 4 + 3]!;
      const scale = e === 0 ? 0 : Math.pow(2, e - 136) / exposure;
      const o = (out + (flipX ? width - 1 - x : x)) * 3;
      data[o] = row[x * 4]! * scale;
      data[o + 1] = row[x * 4 + 1]! * scale;
      data[o + 2] = row[x * 4 + 2]! * scale;
    }
  }
  return { width, height, data };
}

/** An environment ready for the GPU: see `prefilterEnvironment`. */
export interface PrefilteredEnvironment {
  width: number;
  height: number;
  /** The whole mip chain, down to one texel: RGBA half floats, top row first. */
  levels: Uint16Array[];
  /**
   * Diffuse light as nine RGB coefficients: the light a matte white surface
   * facing `n` reflects is c0 + c1 y + c2 z + c3 x + c4 xy + c5 yz +
   * c6 (3z² - 1) + c7 xz + c8 (x² - y²), with x, y, z the direction in the
   * map's own space.
   */
  sh: Float32Array;
}

const floatBits = new Float32Array(1);
const intBits = new Uint32Array(floatBits.buffer);

/** A number as a 16-bit float (round to nearest; clamped to the largest finite one). */
export function toHalf(value: number): number {
  if (!(value > 0)) return value < 0 ? 0x8000 | toHalf(-value) : 0; // zero and NaN
  if (value >= 65504) return 0x7bff;
  floatBits[0] = value;
  const bits = intBits[0]!;
  const exponent = ((bits >>> 23) & 0xff) - 127 + 15;
  const mantissa = bits & 0x7fffff;
  if (exponent <= 0) {
    if (exponent < -10) return 0;
    // Subnormal: the leading 1 moves into the mantissa.
    const shifted = (mantissa | 0x800000) >>> (1 - exponent);
    return (shifted + 0x1000) >>> 13;
  }
  // Rounding may carry into the exponent, which is then still the right number.
  return ((exponent << 10) | (mantissa >>> 13)) + ((mantissa >>> 12) & 1);
}

/** Halves an equirectangular image (box filter; odd sizes drop the last row or column). */
function halve(source: Float32Array, width: number, height: number): { data: Float32Array; width: number; height: number } {
  const w = Math.max(1, width >> 1);
  const h = Math.max(1, height >> 1);
  const data = new Float32Array(w * h * 3);
  const sx = width > 1 ? 2 : 1;
  const sy = height > 1 ? 2 : 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let j = 0; j < sy; j++) for (let i = 0; i < sx; i++) sum += source[((y * sy + j) * width + x * sx + i) * 3 + c]!;
        data[(y * w + x) * 3 + c] = sum / (sx * sy);
      }
    }
  }
  return { data, width: w, height: h };
}

/** Resamples to a given size by averaging the source pixels under each new one (for shrinking) or taking the nearest. */
function resample(image: HdrImage, width: number, height: number): Float32Array {
  if (image.width === width && image.height === height) return image.data;
  const out = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor((y * image.height) / height);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * image.height) / height));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor((x * image.width) / width);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * image.width) / width));
      let r = 0, g = 0, b = 0;
      for (let j = y0; j < y1; j++) {
        for (let i = x0; i < x1; i++) {
          const o = (j * image.width + i) * 3;
          r += image.data[o]!;
          g += image.data[o + 1]!;
          b += image.data[o + 2]!;
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * width + x) * 3;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
    }
  }
  return out;
}

/**
 * The GGX roughness (alpha) that mip `level` of a map `last + 1` levels deep
 * stands for: the inverse of how the renderer picks a level
 * (level = last + log2(0.318 alpha)).
 */
export function levelAlpha(level: number, last: number): number {
  return Math.min(1, Math.pow(2, level - last) / 0.318);
}

/**
 * Blurs one level for its roughness: every texel becomes the light a
 * mirror-like surface of that roughness reflects towards its direction,
 * that is the map weighted by the GGX lobe around it (and by the cosine,
 * as the split-sum approximation has it). Rows are latitudes, so the
 * weights depend only on the two rows and the distance in longitude: one
 * kernel row serves a whole row of texels.
 */
function blurLevel(source: Float32Array, width: number, height: number, alpha: number): Float32Array {
  const out = new Float32Array(width * height * 3);
  const a2 = alpha * alpha;
  // The lobe's weight relative to its peak falls below a thousandth past this angle from the centre.
  const tanHalf = alpha * Math.sqrt(Math.sqrt(1000) - 1);
  const reach = Math.min(Math.PI / 2, 2 * Math.atan(tanHalf));
  const cosReach = Math.cos(reach);
  const cosLongitude = new Float32Array(width);
  for (let i = 0; i < width; i++) cosLongitude[i] = Math.cos((i * 2 * Math.PI) / width);
  const sinLat = new Float32Array(height);
  const cosLat = new Float32Array(height);
  for (let y = 0; y < height; y++) {
    const latitude = (0.5 - (y + 0.5) / height) * Math.PI;
    sinLat[y] = Math.sin(latitude);
    cosLat[y] = Math.cos(latitude);
  }
  const kernel = new Float32Array(width);
  const rows = Math.ceil((reach / Math.PI) * height) + 1;
  const acc = new Float64Array(width * 3);
  for (let y = 0; y < height; y++) {
    acc.fill(0);
    let total = 0;
    for (let j = Math.max(0, y - rows); j <= Math.min(height - 1, y + rows); j++) {
      const a = sinLat[y]! * sinLat[j]!;
      const b = cosLat[y]! * cosLat[j]!;
      // How far in longitude the lobe reaches on this row.
      // (The cosine only falls with the distance, so the first texel outside ends the row.)
      let span = -1;
      for (let i = 0; i <= width >> 1; i++) {
        const nl = a + b * cosLongitude[i]!;
        if (nl <= cosReach || nl <= 0) break;
        const t = ((1 + nl) / 2) * (a2 - 1) + 1;
        kernel[i] = (nl / (t * t)) * cosLat[j]!;
        span = i;
      }
      if (span < 0) continue;
      const row = j * width * 3;
      for (let i = -span; i <= span; i++) {
        const weight = kernel[i < 0 ? -i : i]!;
        // Both ends of a full circle are the same texel: count it once.
        if (i === -span && span > 0 && span * 2 >= width) continue;
        total += weight;
        for (let x = 0; x < width; x++) {
          let from = x + i;
          if (from < 0) from += width;
          else if (from >= width) from -= width;
          const s = row + from * 3;
          const o = x * 3;
          acc[o] += source[s]! * weight;
          acc[o + 1] += source[s + 1]! * weight;
          acc[o + 2] += source[s + 2]! * weight;
        }
      }
    }
    const o = y * width * 3;
    if (total > 0) for (let i = 0; i < width * 3; i++) out[o + i] = acc[i]! / total;
    else out.set(source.subarray(o, o + width * 3), o);
  }
  return out;
}

/**
 * Prepares an equirectangular (2:1 panorama) image as an environment map:
 * a mip chain in which each level is the map blurred for the roughness the
 * renderer reads it at, so that rough metal shows soft highlights where a
 * bright sun is instead of a blocky average, and nine spherical harmonics
 * coefficients for the diffuse light. `size` is the width of the largest
 * level (a power of two; default: the image's, at most 1024).
 */
export function prefilterEnvironment(image: HdrImage, options: { size?: number } = {}): PrefilteredEnvironment {
  const limit = options.size ?? 1024;
  let width = 2;
  while (width * 2 <= Math.min(image.width, limit)) width *= 2;
  const height = width / 2;
  const last = Math.log2(width);
  // Radiance that 16-bit floats cannot hold is clipped; so is anything not a number.
  const base = Float32Array.from(resample(image, width, height), (v) => (v > 0 ? Math.min(v, 65504) : 0));

  // Plain halvings first, then each blurred at its own size.
  const plain: Array<{ data: Float32Array; width: number; height: number }> = [{ data: base, width, height }];
  while (plain.length <= last) {
    const above = plain[plain.length - 1]!;
    plain.push(halve(above.data, above.width, above.height));
  }
  const levels: Uint16Array[] = [];
  for (let level = 0; level < plain.length; level++) {
    const { data, width: w, height: h } = plain[level]!;
    // The first level is the map itself; the last two are below anything the renderer reads.
    const blurred = level === 0 || h < 2 ? data : blurLevel(data, w, h, levelAlpha(level, last));
    const half = new Uint16Array(w * h * 4);
    for (let i = 0, o = 0; i < w * h * 3; i += 3, o += 4) {
      half[o] = toHalf(blurred[i]!);
      half[o + 1] = toHalf(blurred[i + 1]!);
      half[o + 2] = toHalf(blurred[i + 2]!);
      half[o + 3] = 0x3c00; // 1
    }
    levels.push(half);
  }

  // Diffuse light: the map projected onto the first nine spherical harmonics,
  // from a small level (they hold nothing finer).
  const small = plain[Math.min(plain.length - 1, Math.max(0, last - 6))]!;
  const sh = new Float64Array(27);
  let solid = 0;
  for (let y = 0; y < small.height; y++) {
    const latitude = (0.5 - (y + 0.5) / small.height) * Math.PI;
    const weight = Math.cos(latitude);
    const dy = Math.sin(latitude);
    for (let x = 0; x < small.width; x++) {
      const longitude = ((x + 0.5) / small.width - 0.5) * 2 * Math.PI;
      const dx = Math.cos(latitude) * Math.cos(longitude);
      const dz = Math.cos(latitude) * Math.sin(longitude);
      const basis = [
        0.282095, 0.488603 * dy, 0.488603 * dz, 0.488603 * dx, 1.092548 * dx * dy, 1.092548 * dy * dz, 0.315392 * (3 * dz * dz - 1), 1.092548 * dx * dz,
        0.546274 * (dx * dx - dy * dy),
      ];
      const o = (y * small.width + x) * 3;
      for (let k = 0; k < 9; k++) {
        for (let c = 0; c < 3; c++) sh[k * 3 + c] += small.data[o + c]! * basis[k]! * weight;
      }
      solid += weight;
    }
  }
  // The cosine lobe's share of each band (pi, 2 pi / 3, pi / 4) over pi, and the basis constants folded in.
  const fold = [0.282095, 0.488603 * (2 / 3), 0.488603 * (2 / 3), 0.488603 * (2 / 3), 1.092548 / 4, 1.092548 / 4, 0.315392 / 4, 1.092548 / 4, 0.546274 / 4];
  const out = new Float32Array(27);
  for (let k = 0; k < 9; k++) {
    for (let c = 0; c < 3; c++) out[k * 3 + c] = (sh[k * 3 + c]! * ((4 * Math.PI) / solid)) * fold[k]!;
  }
  return { width, height, levels, sh: out };
}
