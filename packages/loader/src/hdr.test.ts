import { describe, expect, it } from 'vitest';
import { isHdr, levelAlpha, parseHdr, prefilterEnvironment, toHalf, type HdrImage } from './hdr.ts';

const header = (width: number, height: number): number[] => [...`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${height} +X ${width}\n`].map((c) => c.charCodeAt(0));

/** A half float back as a number. */
function fromHalf(h: number): number {
  const e = (h >> 10) & 31;
  const m = h & 1023;
  return (h & 0x8000 ? -1 : 1) * (e === 0 ? m * 2 ** -24 : (1 + m / 1024) * 2 ** (e - 15));
}

const diffuse = (sh: Float32Array, [x, y, z]: number[], c = 0): number =>
  sh[c]! + sh[3 + c]! * y! + sh[6 + c]! * z! + sh[9 + c]! * x! + sh[12 + c]! * x! * y! + sh[15 + c]! * y! * z! + sh[18 + c]! * (3 * z! * z! - 1) + sh[21 + c]! * x! * z! + sh[24 + c]! * (x! * x! - y! * y!);

describe('Radiance HDR', () => {
  it('reads flat and run-length encoded pixels', () => {
    // 1, 0.5, 2 as RGBE: mantissas 128, 64, 0 with exponent 129 (x 2), ...
    const flat = new Uint8Array([...header(2, 1), 128, 64, 0, 129, 0, 0, 128, 130]);
    expect(isHdr(flat)).toBe(true);
    const image = parseHdr(flat);
    expect([image.width, image.height]).toEqual([2, 1]);
    expect(Array.from(image.data)).toEqual([1, 0.5, 0, 0, 0, 2]);

    // Eight pixels: a run of 8 for red and the exponent, literals for green, a run and literals for blue.
    const rle = new Uint8Array([
      ...header(8, 1), 2, 2, 0, 8,
      128 + 8, 128,
      8, 0, 32, 64, 96, 128, 160, 192, 224,
      128 + 4, 255, 4, 1, 2, 3, 4,
      128 + 8, 129,
    ]);
    const second = parseHdr(rle);
    expect(second.data[0]).toBe(1);
    expect(second.data[1 + 3 * 4]).toBe(128 / 128);
    expect(second.data[2]).toBeCloseTo(255 / 128);
    expect(second.data[2 + 3 * 7]).toBeCloseTo(4 / 128);
  });

  it('refuses what is not one, and files cut short', () => {
    expect(() => parseHdr(new Uint8Array([1, 2, 3]))).toThrow(/not a Radiance/);
    expect(() => parseHdr(new Uint8Array([...header(4, 4), 1, 1, 1, 128]))).toThrow(/cut short/);
  });

  it('converts to half floats', () => {
    expect(toHalf(1)).toBe(0x3c00);
    expect(toHalf(0.5)).toBe(0x3800);
    expect(toHalf(0)).toBe(0);
    expect(toHalf(1e9)).toBe(0x7bff);
    expect(toHalf(2 ** -24)).toBe(1);
    expect(toHalf(NaN)).toBe(0);
    // Eleven bits of precision; fewer below 2^-14.
    for (const v of [0.001, 0.1, 0.333, 3.14159, 100.5, 12345.678]) expect(Math.abs(fromHalf(toHalf(v)) / v - 1)).toBeLessThan(1 / 2048);
    expect(fromHalf(toHalf(6e-6)) / 6e-6).toBeCloseTo(1, 1);
  });
});

describe('environment prefiltering', () => {
  const uniform = (value: number[]): HdrImage => {
    const data = new Float32Array(64 * 32 * 3);
    for (let i = 0; i < data.length; i += 3) data.set(value, i);
    return { width: 64, height: 32, data };
  };

  it('leaves an even light as it is, at every level and as diffuse light', () => {
    const env = prefilterEnvironment(uniform([0.5, 1, 2]));
    expect([env.width, env.height, env.levels.length]).toEqual([64, 32, 7]);
    env.levels.forEach((level, k) => {
      expect(level.length).toBe(Math.max(1, 64 >> k) * Math.max(1, 32 >> k) * 4);
      for (let i = 0; i < level.length; i += 4) {
        expect(fromHalf(level[i]!)).toBeCloseTo(0.5, 3);
        expect(fromHalf(level[i + 2]!)).toBeCloseTo(2, 3);
        expect(level[i + 3]).toBe(0x3c00);
      }
    });
    for (const n of [[0, 1, 0], [1, 0, 0], [0, 0, -1], [0.6, -0.8, 0]]) {
      expect(diffuse(env.sh, n, 0)).toBeCloseTo(0.5, 2);
      expect(diffuse(env.sh, n, 2)).toBeCloseTo(2, 2);
    }
  });

  it('spreads a small bright light by roughness and keeps its energy', () => {
    // A sun on the horizon in the middle of the image: direction +X.
    const image = uniform([0, 0, 0]);
    let solid = 0;
    for (const y of [15, 16]) {
      for (const x of [31, 32]) {
        image.data[(y * 64 + x) * 3] = 1000;
        solid += Math.cos((0.5 - (y + 0.5) / 32) * Math.PI) * (Math.PI / 32) * ((2 * Math.PI) / 64);
      }
    }
    const env = prefilterEnvironment(image);
    const mean = (k: number): number => {
      const w = 64 >> k, h = 32 >> k;
      let sum = 0, weights = 0;
      for (let y = 0; y < h; y++) {
        const weight = Math.cos((0.5 - (y + 0.5) / h) * Math.PI);
        for (let x = 0; x < w; x++) sum += fromHalf(env.levels[k]![(y * w + x) * 4]!) * weight;
        weights += weight * w;
      }
      return sum / weights;
    };
    const peak = (k: number): number => Math.max(...Array.from(env.levels[k]!).filter((_, i) => i % 4 === 0).map(fromHalf));
    // Peaks fall as the lobe widens; the light does not vanish or multiply.
    expect(peak(0)).toBeCloseTo(1000, 0);
    for (let k = 1; k <= 4; k++) {
      expect(peak(k)).toBeLessThan(peak(k - 1));
      expect(mean(k) / mean(0)).toBeGreaterThan(0.5);
      expect(mean(k) / mean(0)).toBeLessThan(1.5);
    }
    // Blurred levels are smooth: no texel next to the peak is dark at the roughest level read.
    expect(levelAlpha(4, 6)).toBeCloseTo(0.786, 2);
    // Diffuse: a matte surface facing the sun gets radiance x solid angle / pi (SH9 runs a few percent high), one facing away next to nothing.
    const expected = (1000 * solid) / Math.PI;
    expect(diffuse(env.sh, [1, 0, 0]) / expected).toBeGreaterThan(0.9);
    expect(diffuse(env.sh, [1, 0, 0]) / expected).toBeLessThan(1.15);
    expect(Math.abs(diffuse(env.sh, [-1, 0, 0])) / expected).toBeLessThan(0.1);
    expect(diffuse(env.sh, [0, 1, 0]) / expected).toBeLessThan(0.4);
  });

  it('puts the top of the image up', () => {
    const image = uniform([0, 0, 0]);
    for (let x = 0; x < 64; x++) for (let y = 0; y < 4; y++) image.data[(y * 64 + x) * 3 + 1] = 10;
    const env = prefilterEnvironment(image);
    expect(diffuse(env.sh, [0, 1, 0], 1)).toBeGreaterThan(diffuse(env.sh, [1, 0, 0], 1) * 3);
    expect(Math.abs(diffuse(env.sh, [0, -1, 0], 1))).toBeLessThan(diffuse(env.sh, [0, 1, 0], 1) * 0.1);
  });
});
